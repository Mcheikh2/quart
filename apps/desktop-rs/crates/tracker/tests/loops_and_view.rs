//! `Tracker: loops and view` (tracker.test.ts).

mod common;

use std::cell::Cell;
use std::rc::Rc;

use common::*;
use quart_core::api::EntryDto;
use quart_core::bridge::NoticeKind;
use quart_core::i18n::Locale;
use quart_core::ports::Capture;
use quart_core::testing::Gate;
use quart_core::time::parse_iso;

#[test]
fn sync_runs_every_five_seconds_and_right_after_a_change_the_heartbeat_each_minute_while_running_only() {
    scenario(async |h| {
        let tr = h.boot().await;
        h.until("09:03:00").await;
        assert_eq!(h.api.heartbeat.count(), 0);
        tr.start_timer(P1, None).await.unwrap();
        h.settle().await; // no time passes: sent right after the change, not by the 5-second loop
        assert_eq!(h.api.upsert_entry.count(), 1);
        h.work_until("09:06:00").await;
        assert_eq!(h.api.heartbeat.count(), 3);
        tr.stop().await.unwrap();
        h.until("09:10:00").await;
        assert_eq!(h.api.heartbeat.count(), 3);

        // A failed send is retried by the 5-second loop.
        refuse_once(&h.api.upsert_entry, api_error(503, "unavailable"));
        tr.start_timer(P1, None).await.unwrap();
        h.settle().await;
        assert_eq!(tr.view().pending, 1);
        h.time.advance(5 * SEC).await;
        assert_eq!(tr.view().pending, 0);
    });
}

#[test]
fn today_and_week_come_from_the_summary_activity_from_local_input() {
    scenario(async |h| {
        let tr = h.boot().await;
        assert_eq!(tr.view().today.worked_seconds, 3600);
        assert_eq!(tr.view().week.worked_seconds, 7200);
        assert_eq!(tr.view().today.activity, None);
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:01:00").await; // input every second
        h.until("09:02:00").await; // then a minute without
        let activity = tr.view().today.activity.unwrap();
        assert!((activity - 0.5).abs() < 0.05, "{activity}");
        let views = Rc::new(Cell::new(0));
        let count = views.clone();
        let listening = tr.on_view(Rc::new(move |_| count.set(count.get() + 1)));
        h.until("09:03:01").await;
        drop(listening);
        let heard = views.get();
        assert!(heard > 0);
        h.until("09:04:01").await;
        assert_eq!(views.get(), heard);
    });
}

#[test]
fn today_and_this_week_never_go_backwards_on_a_switch_or_a_stop() {
    scenario(async |h| {
        // Like the server: an hour before today, plus every entry up to now.
        let (entries, clock) = (h.server.entries.clone(), h.time.clone());
        let summary = Rc::new(move || {
            let ms = |text: &str| parse_iso(text).unwrap();
            let seconds = |e: EntryDto| (e.ended_at.as_deref().map_or(clock.now(), ms) - ms(&e.started_at)).div_euclid(SEC);
            let worked = 3600 + entries.all().into_iter().map(seconds).sum::<i64>();
            summary_of(worked, 3600 + worked)
        });
        let usual = summary.clone();
        h.api.own_summary.answer(move |()| Ok(usual()));
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:01:30").await; // the minute's summary came at 09:01:00
        assert_eq!(tr.view().today.worked_seconds, 3600 + 90);
        // A switch is a new entry, but the timer never stopped.
        let gate = Gate::default();
        let late = summary.clone();
        h.api.own_summary.once_async(gate.then(move |()| Ok(late())));
        tr.switch_to(P2, None).await.unwrap();
        assert_eq!(tr.view().today.worked_seconds, 3600 + 90);
        assert_eq!(tr.view().week.worked_seconds, 7200 + 90);
        h.time.set(h.time.now() + 10 * SEC);
        assert_eq!(tr.view().today.worked_seconds, 3600 + 100);
        gate.open();
        h.settle().await;
        assert_eq!(tr.view().today.worked_seconds, 3600 + 100);

        // Stopped: the time since the last summary stays until a new summary has it.
        let gate = Gate::default();
        h.api.own_summary.once_async(gate.then(move |()| Ok(summary())));
        let before = h.api.own_summary.count();
        tr.stop().await.unwrap();
        wait_for("the summary after the stop", || h.api.own_summary.count() == before + 1).await;
        h.time.set(h.time.now() + 5 * SEC);
        assert_eq!(tr.view().today.worked_seconds, 3600 + 100);
        assert_eq!(tr.view().week.worked_seconds, 7200 + 100);
        gate.open();
        h.settle().await;
        assert_eq!(tr.view().today.worked_seconds, 3600 + 100);
        assert_eq!(tr.view().week.worked_seconds, 7200 + 100);
    });
}

#[test]
fn a_capture_failure_shows_a_translated_notice() {
    scenario(async |h| {
        let tr = h.boot().await;
        h.allow_logs(&[Line::Starting("Screen capture failed")]);
        h.capturer.0.once(|()| Ok(Capture::default()));
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:05:10").await;
        assert_eq!(h.encoder.0.count(), 0);
        let notices = tr.view().notices;
        assert_eq!(notices.len(), 1);
        assert_eq!((notices[0].kind, notices[0].title.as_str()), (NoticeKind::CaptureFailed, "Capture manquée"));
        assert!(notices[0].text.contains("écran"));
        assert_eq!(notices[0].action, None);
    });
}

#[test]
fn notices_follow_the_language_and_can_be_dismissed() {
    scenario(async |h| {
        let tr = h.boot().await;
        h.allow_logs(&[Line::Starting("Screen capture failed")]);
        h.capturer.0.once(|()| Ok(Capture::default()));
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:05:10").await;
        assert_eq!(tr.view().user.unwrap().locale, Locale::Fr);
        tr.set_locale(Locale::En);
        let view = tr.view();
        assert_eq!(view.user.unwrap().locale, Locale::En);
        assert!(view.notices[0].text.to_lowercase().contains("screen"));
        tr.dismiss_notice(&view.notices[0].id);
        assert_eq!(tr.view().notices, []);
    });
}

/// `the bridge handlers map every command onto the tracker`: there is no bridge object any more, so
/// the commands themselves.
#[test]
fn a_start_and_a_stop_show_in_the_view_as_soon_as_they_answer() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        assert!(is_running(&tr));
        tr.stop().await.unwrap();
        assert!(!is_running(&tr));
    });
}
