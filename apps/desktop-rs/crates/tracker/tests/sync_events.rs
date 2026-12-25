//! `Tracker: sync events` (tracker.test.ts).

mod common;

use std::cell::Cell;
use std::rc::Rc;

use common::*;
use quart_core::api::{CompanyStatus, RunningEntryResponse};
use quart_core::bridge::{IdleResolution, NoticeKind};
use quart_core::i18n::Locale;
use quart_core::task::LocalFuture;
use quart_core::testing::{FsAnswer, Gate};
use quart_tracker::{CommandResult, Tracker};

const FR_STOPPED_HERE: &str = "Votre temps est suivi sur un autre appareil, ce minuteur s'est donc arrêté.";

#[test]
fn a_refused_entry_and_its_adoption_are_applied_together_never_the_stop_in_between() {
    scenario(async |h| {
        let tr = h.boot().await;
        // A deletion on the web cut [09:10, 09:20) out of the entry: it ends at 09:10, its tail runs from 09:20.
        let tail = entry(E9, P1, "09:20:00", None);
        refuse(&h.api.upsert_entry, api_error(503, "unavailable"));
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:21:00").await;
        h.api.upsert_entry.answer(|(id, body)| Ok(ended(stored(&id, &body), "09:10:00")));
        give(&h.api.running, RunningEntryResponse { entry: Some(tail) });
        h.work_until("09:28:00").await; // the next retry is answered "closed"

        // The refused entry stops the timer, the adoption takes the tail: one change for the tracker.
        assert_eq!(running_id(&tr), E9);
        assert_eq!(h.hook.starts(), 1);
        assert_eq!(h.hook.stops(), 0);
        assert!(h.hook.is_active());
        let refused = "Le serveur ne l'a pas acceptée et elle ne sera pas renvoyée. Vérifiez votre feuille de temps sur le web.";
        assert_eq!(notice_texts(&tr), [(NoticeKind::Dropped, refused.to_owned())]);
    });
}

#[test]
fn the_other_device_notice_says_this_timer_stopped_only_when_it_ran_here() {
    scenario(async |h| {
        // First sign-in while the person's timer already runs on another computer: nothing ran here.
        h.server.entries.set(entry(E9, P1, "08:30:00", None));
        let tr = h.boot().await;
        assert!(!is_running(&tr));
        let elsewhere =
            "Votre temps est suivi sur un autre appareil. Ce poste n'enregistre rien tant que vous n'y démarrez pas le minuteur.";
        assert_eq!(notice_texts(&tr), [(NoticeKind::OtherDevice, elsewhere.to_owned())]);
        tr.set_locale(Locale::En);
        assert_eq!(
            tr.view().notices[0].text,
            "Your time is being tracked on another device. This computer records nothing unless you start the timer here."
        );
        tr.set_locale(Locale::Fr);

        // This timer ran, then another device started one: it stopped here.
        h.server.entries.delete(E9);
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        h.server.entries.close(&running_id(&tr), "09:01:00");
        h.server.entries.set(entry(E9, P1, "09:01:00", None));
        h.suspend_and_resume(); // a reconcile, as after a wake-up
        h.settle().await;
        assert!(!is_running(&tr));
        assert_eq!(notice_texts(&tr), [(NoticeKind::OtherDevice, FR_STOPPED_HERE.to_owned())]);
    });
}

#[test]
fn taken_over_while_nobody_was_here_the_stop_goes_out_at_the_idle_start_not_at_the_takeover() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:01:00").await;
        h.until("09:06:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        // Sara walked to the office PC and started there at 09:30, which closed this entry at 09:30.
        h.until("09:35:00").await;
        h.server.entries.close(&e1, "09:30:00");
        h.server.entries.set(entry(E9, P1, "09:30:00", None));
        h.suspend_and_resume(); // any reconcile
        h.settle().await;
        assert_eq!(h.ends_sent(&e1), [None, Some(iso("09:01:00"))]);
        assert!(!is_running(&tr));
        assert_eq!(idle_since(&tr), None);
        assert_eq!(tr.view().last_stopped_at, Some(iso("09:01:00")));
        assert_eq!(notice_texts(&tr), [(NoticeKind::OtherDevice, FR_STOPPED_HERE.to_owned())]);
        assert!(!h.hook.is_active());
    });
}

#[test]
fn a_timer_started_on_another_device_stops_this_one_within_a_minute_the_idle_prompt_open_or_not() {
    scenario(async |h| {
        let take_over = |entry_id: &str, start: &str| {
            h.server.entries.close(entry_id, start);
            h.server.entries.set(entry(E9, P2, start, None));
        };
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:02:10").await;
        take_over(&e1, "09:02:10");
        let running_calls = h.api.running.count();
        h.work_until("09:03:05").await; // the minute tick at 09:03
        assert!(h.api.running.count() > running_calls);
        assert!(!is_running(&tr));
        assert_eq!(notice_kinds(&tr), [NoticeKind::OtherDevice]);
        assert!(!h.hook.is_active());
        // No reconcile while stopped: one GET a minute only while a timer runs here.
        let stopped_calls = h.api.running.count();
        h.until("09:10:00").await;
        assert_eq!(h.api.running.count(), stopped_calls);

        // With the idle prompt open: it closes as discarded, the stop at its start.
        h.server.entries.delete(E9);
        tr.start_timer(P1, None).await.unwrap();
        let e2 = running_id(&tr);
        h.work_until("09:11:00").await;
        h.until("09:17:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:11:00")));
        take_over(&e2, "09:17:00");
        h.until("09:18:30").await;
        assert!(!is_running(&tr));
        assert_eq!(idle_since(&tr), None);
        assert_eq!(h.ends_sent(&e2), [None, Some(iso("09:11:00"))]);
    });
}

/// `press` comes while a refused entry and its adoption are being applied: the adopted tail stops,
/// and is never left running.
fn a_stop_in_the_middle_of_an_adoption(press: impl FnOnce(&Rc<Tracker>) -> LocalFuture<CommandResult>) {
    scenario(async |h| {
        let tr = h.boot().await;
        // A deletion on the web cut [09:10, 09:20) out of the entry: it ends at 09:10, its tail runs from 09:20.
        let tail = entry(E9, P1, "09:20:00", None);
        refuse(&h.api.upsert_entry, api_error(503, "unavailable"));
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:01:00").await;
        h.until("09:21:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        let server = h.server.clone();
        h.api.upsert_entry.answer(move |(id, body)| {
            if id == E9 { server.store_entry(&id, &body) } else { Ok(ended(stored(&id, &body), "09:10:00")) }
        });
        give(&h.api.running, RunningEntryResponse { entry: Some(tail) });
        // Hold the timer between the two events: its transient "stopped" is being saved.
        let held = Gate::default();
        let in_between = Rc::new(Cell::new(false));
        let (gate, reached) = (held.clone(), in_between.clone());
        h.disk.before_write(move |path, text| {
            if !path.contains("timer.json") || reached.get() || !text.contains("\"stopped\"") {
                return FsAnswer::Go;
            }
            reached.set(true);
            let gate = gate.clone();
            FsAnswer::Wait(Box::pin(async move { gate.passed().await }))
        });
        h.suspend_and_resume(); // the queued start goes out now, and is answered "closed"
        wait_for("the stop in between", || in_between.get()).await;
        let pressed = press(&tr);
        held.open();
        soon("the stop", pressed).await.unwrap();
        h.settle().await;
        assert!(!is_running(&tr));
        assert_eq!(idle_since(&tr), None);
        // The tail stops at once: the idle span is not billed.
        assert_eq!(h.ends_sent(E9), [Some(iso("09:20:01"))]);
        assert!(!h.hook.is_active());
    });
}

#[test]
fn a_stop_while_a_refused_entry_and_its_adoption_are_applied_stops_the_adopted_tail() {
    a_stop_in_the_middle_of_an_adoption(Tracker::stop);
}

#[test]
fn a_discard_stop_while_a_refused_entry_and_its_adoption_are_applied_stops_the_adopted_tail() {
    a_stop_in_the_middle_of_an_adoption(|tr| tr.resolve_idle(IdleResolution::DiscardStop));
}

#[test]
fn discard_and_continue_starts_nothing_while_the_company_turns_read_only() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:01:00").await;
        h.until("09:06:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        // The company turns read-only; its stop (of the open prompt, at the idle start) is being written.
        give(&h.api.me, sara_with(|me| me.company.status = CompanyStatus::ReadOnly));
        let held = Gate::default();
        let writing = Rc::new(Cell::new(false));
        let (gate, reached) = (held.clone(), writing.clone());
        h.disk.before_write(move |path, text| {
            if !path.contains("outbox.json") || reached.get() || !text.contains(&iso("09:01:00")) {
                return FsAnswer::Go;
            }
            reached.set(true);
            let gate = gate.clone();
            FsAnswer::Wait(Box::pin(async move { gate.passed().await }))
        });
        h.suspend_and_resume();
        wait_for("the stop being written", || writing.get()).await;
        let answered = tr.resolve_idle(IdleResolution::DiscardContinue);
        held.open();
        soon("the answer", answered).await.unwrap();
        h.settle().await;
        assert!(!is_running(&tr));
        // A start like any other: refused, so no new entry.
        assert!(h.upserts().iter().all(|u| u.id == e1));
        assert!(h.queued_entries().await.iter().all(|(id, _)| *id == e1));
        assert!(notice_kinds(&tr).contains(&NoticeKind::CompanyReadOnly));
    });
}

#[test]
fn a_read_only_company_stops_the_timer_and_shows_a_notice() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        refuse(&h.api.upload_blocks, api_error(403, "company_read_only"));
        h.work_until("09:10:30").await;

        assert!(!is_running(&tr));
        assert!(!h.hook.is_active());
        let notices = tr.view().notices;
        assert_eq!(notices.len(), 1);
        assert_eq!((notices[0].kind, notices[0].title.as_str()), (NoticeKind::CompanyReadOnly, "Entreprise en lecture seule"));
        assert!(notices[0].text.contains("en pause"));
        assert_eq!(notices[0].action, None);
        // The stop still goes out while read-only.
        let last = h.upserts().pop().unwrap();
        assert_eq!(last.id, e1);
        assert!(last.ended_at.is_some_and(|end| end.starts_with("2026-11-09T09:10:0")));

        tr.start_timer(P1, None).await.unwrap();
        h.settle().await;
        assert!(!is_running(&tr));
        assert_eq!(h.upserts().iter().filter(|u| u.ended_at.is_none()).count(), 1);
    });
}

#[test]
fn a_401_signs_out_stops_tracking_and_keeps_the_queue() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:01:00").await;
        refuse(&h.api.upsert_entry, api_error(401, "unauthorized"));
        refuse(&h.api.upload_blocks, api_error(401, "unauthorized"));
        tr.switch_to(P2, None).await.unwrap();
        h.settle().await;

        let view = tr.view();
        assert!(!view.signed_in);
        assert_eq!(view.user, None);
        assert!(!view.timer.is_running());
        assert_eq!(notice_kinds(&tr), [NoticeKind::SignedOut]);
        assert!(view.pending > 0);
        assert_eq!(h.tokens.value(), None);
        assert!(!h.hook.is_active());
        assert_eq!(h.time.active(), 0);
    });
}
