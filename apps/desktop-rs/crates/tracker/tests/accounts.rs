//! `Tracker: accounts` (tracker.test.ts).

mod common;

use std::time::Duration;

use common::*;
use quart_core::api::{EntryDto, EntrySource, EntryUpsert, RunningEntryResponse, ScreenshotDto};
use quart_core::bridge::{BridgeErrorCode, NoticeKind};
use quart_core::i18n::Locale;
use quart_core::task::start;
use quart_core::testing::{FsAnswer, Gate};

const MOVED: Line = Line::Holding("previous queue was moved");

#[test]
fn a_launch_whose_saved_key_is_refused_still_syncs_after_signing_in_again() {
    scenario(async |h| {
        let first = h.boot().await;
        first.dispose(); // quit; the key stays saved
        refuse(&h.api.me, api_error(401, "unauthorized"));
        // The launch reconcile is a round trip: the 401 sign-out is over before the launch pumps.
        h.api.running.once_async(|()| {
            Box::pin(async {
                tokio::time::sleep(Duration::from_millis(50)).await;
                Ok(RunningEntryResponse { entry: None })
            })
        });
        let tr = h.start().await;
        assert!(!tr.view().signed_in);
        assert_eq!(notice_kinds(&tr), [NoticeKind::SignedOut]);

        give(&h.api.me, sara());
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        tr.stop().await.unwrap();
        h.settle().await;
        let ends: Vec<_> = h.upserts().into_iter().map(|u| u.ended_at).collect();
        assert_eq!(ends, [None, Some(iso("09:01:00"))]);
        assert_eq!(tr.view().pending, 0);
    });
}

#[test]
fn a_start_or_switch_during_the_sign_out_drain_is_refused_with_a_translated_notice() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:01:00").await;
        let gate = Gate::default();
        let server = h.server.clone();
        h.api.upsert_entry.answer_async(gate.then(move |(id, body): (String, EntryUpsert)| server.store_entry(&id, &body)));
        let out = tr.sign_out();
        // The drain is sending the stop and waits for the answer.
        wait_for("the stop being sent", || h.upserts().iter().any(|u| u.ended_at.is_some())).await;
        tr.start_timer(P2, None).await.unwrap();
        tr.switch_to(P2, None).await.unwrap();
        let busy = "Une connexion ou une déconnexion est en cours. Le minuteur pourra démarrer ensuite.";
        assert!(notice_texts(&tr).contains(&(NoticeKind::AccountBusy, busy.to_owned())));
        gate.open();
        soon("the sign-out", out).await.unwrap();
        h.settle().await;
        assert!(!tr.view().signed_in);
        assert!(!is_running(&tr));
        assert_eq!(h.upserts().iter().filter(|u| u.ended_at.is_none()).count(), 1);
        assert!(h.queued_entries().await.iter().all(|(_, body)| body.ended_at.is_some()));
    });
}

/// Not in tracker.test.ts: the order comes from the original's code. The start's change is sent under
/// the session it was asked in, so a refused key is no news for someone already signing out.
#[test]
fn a_start_being_written_is_sent_before_the_sign_out_waiting_for_it_begins() {
    scenario(async |h| {
        let tr = h.boot().await;
        refuse(&h.api.upsert_entry, api_error(401, "unauthorized"));
        let summaries = h.api.own_summary.count();
        let started = tr.start_timer(P1, None);
        let out = tr.sign_out();
        started.await.unwrap();
        soon("the sign-out", out).await.unwrap();
        h.settle().await;
        assert!(!tr.view().signed_in && !is_running(&tr));
        assert_eq!(notice_kinds(&tr), []);
        assert_eq!(h.api.own_summary.count(), summaries + 1);
        assert_eq!(h.queued_entries().await.len(), 2);
    });
}

#[test]
fn two_sign_ins_at_the_same_time_run_once() {
    scenario(async |h| {
        let tr = h.start().await;
        let (a, b) = (h.sign_in_as(&tr, SARA), h.sign_in_as(&tr, SARA));
        assert_eq!((a.await, b.await), (Ok(()), Ok(())));
        assert_eq!(h.browser.request.count(), 1);
        assert_eq!(h.api.device_code.count(), 1);
        assert!(tr.view().signed_in);
    });
}

#[test]
fn a_sign_out_stops_the_timer_first_and_keeps_the_queue_which_the_same_person_resumes() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:02:00").await;
        refuse(&h.api.upsert_entry, offline());
        refuse(&h.api.upload_blocks, offline());
        tr.sign_out().await.unwrap();
        h.settle().await;
        assert_eq!(h.tokens.value(), None);
        let view = tr.view();
        assert!(!view.signed_in && view.user.is_none() && !view.timer.is_running());
        assert!(h.queued_entries().await.iter().any(|(_, body)| body.ended_at == Some(iso("09:02:00"))));

        h.server.takes_entries(&h.api);
        h.server.takes_blocks(&h.api);
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        assert_eq!(tr.view().pending, 0);
        assert!(h.upserts().iter().any(|u| u.ended_at == Some(iso("09:02:00"))));
        assert!(h.server.entries.all().iter().any(|e| e.ended_at == Some(iso("09:02:00"))));
    });
}

#[test]
fn signing_in_as_another_person_moves_the_old_queue_aside() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let tr = h.boot().await;
        refuse(&h.api.upsert_entry, offline());
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:01:00").await;
        tr.sign_out().await.unwrap();
        h.settle().await;

        h.server.takes_entries(&h.api);
        give(&h.api.me, noa());
        let sent_before = h.api.upsert_entry.count();
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        h.settle().await;
        let moved = h.files_starting(&format!("outbox.prev-{U1}-"));
        assert_eq!(moved.len(), 1, "{moved:?}");
        assert!(moved[0].ends_with(".json"));
        let old = h.read_json(&moved[0]).await;
        assert!(old["ops"].as_array().unwrap().len() >= 2);
        let view = tr.view();
        assert!(view.signed_in && !view.timer.is_running());
        assert_eq!((user_name(&view), view.pending), (Some("Noa"), 0));
        // Nothing of Sara's queue was sent under Noa's session.
        assert_eq!(h.api.upsert_entry.count(), sent_before);
    });
}

#[test]
fn the_language_picked_in_the_app_is_the_persons_and_never_passes_to_the_next_one() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let tr = h.boot().await;
        assert_eq!(tr.view().locale, Locale::Fr);
        tr.set_locale(Locale::En);
        assert_eq!(tr.view().locale, Locale::En);
        // Signed out, the sign-in screen keeps Sara's choice; Noa's sign-in doesn't.
        tr.sign_out().await.unwrap();
        assert_eq!(tr.view().locale, Locale::En);
        give(&h.api.me, noa());
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        assert_eq!(tr.view().locale, Locale::Fr);

        // A choice made on the sign-in screen is for the sign-in that follows, and then stays that person's.
        tr.sign_out().await.unwrap();
        tr.set_locale(Locale::En);
        assert_eq!(tr.view().locale, Locale::En);
        give(&h.api.me, sara());
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        assert_eq!(tr.view().locale, Locale::En);
        h.settle().await;
        tr.dispose();
        let again = h.start().await;
        assert_eq!(again.view().locale, Locale::En);
        again.sign_out().await.unwrap();
        give(&h.api.me, noa());
        assert_eq!(h.sign_in_as(&again, NOA).await, Ok(()));
        assert_eq!(again.view().locale, Locale::Fr);
    });
}

#[test]
fn a_language_saved_by_an_older_app_with_nobody_known_to_have_chosen_it_is_not_applied() {
    scenario(async |h| {
        let first = h.boot().await;
        first.dispose();
        let mut cached = h.read_json("session.json").await;
        let fields = cached.as_object_mut().unwrap();
        fields.remove("localeFor");
        fields.insert("locale".into(), "en".into());
        h.write_json("session.json", &cached);
        let tr = h.start().await;
        assert_eq!(tr.view().locale, Locale::Fr);
    });
}

/* ---------- answers to a finished session (the session's epoch) ---------- */

#[test]
fn saras_late_me_summary_and_screenshot_list_never_reach_noas_session() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        let (late_me, late_summary) = (Gate::default(), Gate::default());
        h.api.me.once_async(late_me.then(|()| Ok(sara_with(|me| me.company.name = "Sara Co".into()))));
        h.api.own_summary.once_async(late_summary.then(|()| Ok(summary_of(9999, 9999))));
        let (accounts, summaries) = (h.api.me.count(), h.api.own_summary.count());
        h.suspend_and_resume(); // refreshes `me`: in flight
        wait_for("the late me", || h.api.me.count() == accounts + 1).await;
        tr.stop().await.unwrap(); // fetches the summary after the stop: in flight
        wait_for("the late summary", || h.api.own_summary.count() == summaries + 1).await;
        soon("the sign-out", tr.sign_out()).await.unwrap();

        give(&h.api.me, noa());
        give(&h.api.own_summary, summary_of(1200, 1200));
        assert_eq!(soon("the sign-in", h.sign_in_as(&tr, NOA)).await, Ok(()));
        wait_for("Noa's summary", || tr.view().today.worked_seconds == 1200).await;
        // Sara's answers land now, under Noa.
        let saras_shot = ScreenshotDto {
            id: S1.into(),
            block_start: iso("09:00:00"),
            taken_at: iso("09:05:00"),
            blurred: false,
            thumb_url: "https://store.test/sara".into(),
            deletable: true,
        };
        give(&h.api.list_screenshots, vec![saras_shot]);
        late_me.open();
        late_summary.open();
        h.settle().await;
        let view = tr.view();
        assert_eq!(user_name(&view), Some("Noa"));
        assert_eq!(view.company.unwrap().name, "Demo");
        assert_eq!(view.last_shot, None);
        assert_eq!(view.today.worked_seconds, 1200);
    });
}

#[test]
fn a_late_401_for_the_previous_key_neither_signs_the_next_session_out_nor_deletes_its_key() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        let late = Gate::default();
        h.api.heartbeat.once_async(late.then(|_| Err(api_error(401, "unauthorized"))));
        let (heartbeats, clock) = (h.api.heartbeat.count(), h.time.clone());
        let minute = start(async move { clock.fire(MIN).await });
        wait_for("the heartbeat in flight", || h.api.heartbeat.count() > heartbeats).await;
        soon("the sign-out", tr.sign_out()).await.unwrap();
        assert_eq!(soon("the sign-in", h.sign_in_as(&tr, SARA)).await, Ok(()));
        late.open();
        soon("the minute", minute).await;
        h.settle().await;
        assert!(tr.view().signed_in);
        assert_eq!(h.tokens.value().as_deref(), Some("tok-sara@demo.quart"));
        assert!(!notice_kinds(&tr).contains(&NoticeKind::SignedOut));
    });
}

#[test]
fn the_previous_persons_timer_never_writes_over_the_next_persons_timer_file() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let tr = h.boot().await;
        let late = Gate::default();
        // Sara's answer: her timer runs on another computer.
        h.api.running.once_async(late.then(|()| {
            let elsewhere = EntryDto { source: EntrySource::Extension, ..entry(E9, P1, "08:00:00", None) };
            Ok(RunningEntryResponse { entry: Some(elsewhere) })
        }));
        let reconciles = h.api.running.count();
        h.suspend_and_resume(); // Sara's reconcile: in flight
        wait_for("Sara's reconcile", || h.api.running.count() > reconciles).await;
        soon("the sign-out", tr.sign_out()).await.unwrap();
        give(&h.api.me, noa());
        assert_eq!(soon("the sign-in", h.sign_in_as(&tr, NOA)).await, Ok(()));
        tr.start_timer(P1, None).await.unwrap();
        late.open();
        h.settle().await;
        let saved = h.read_json("timer.json").await;
        assert_eq!((&saved["status"], &saved["projectId"]), (&"running".into(), &P1.into()));
        assert!(is_running(&tr));
        assert_eq!(tr.view().notices, []);
    });
}

/* ---------- a queue set aside ---------- */

#[test]
fn another_persons_sign_in_sets_the_queue_aside_and_its_owners_next_sign_in_sends_it() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let tr = h.boot().await;
        refuse(&h.api.upsert_entry, offline());
        refuse(&h.api.upload_blocks, offline());
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:12:00").await;
        tr.sign_out().await.unwrap();
        // The sign-in screen says how many changes are kept on this computer.
        assert!(!tr.view().signed_in);
        assert!(tr.view().pending >= 3);

        // Noa signs in, online: none of Sara's changes go out under Noa's key.
        h.server.takes_entries(&h.api);
        h.server.takes_blocks(&h.api);
        give(&h.api.me, noa());
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        h.settle().await;
        assert_eq!((user_name(&tr.view()), tr.view().pending), (Some("Noa"), 0));
        assert_eq!(h.server.entries.get(&e1), None);
        assert!(h.sent_blocks().iter().all(|b| b.entry_id != e1));
        assert_eq!(h.files_starting(&format!("outbox.prev-{U1}-")).len(), 1);
        tr.sign_out().await.unwrap();

        // Sara signs in again on this computer: her queue goes out first, under her key.
        give(&h.api.me, sara());
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        let sent = h.server.entries.get(&e1).unwrap();
        assert_eq!((sent.started_at, sent.ended_at), (iso("09:00:00"), Some(iso("09:12:00"))));
        let slots: Vec<_> = h.last_blocks().into_iter().filter(|b| b.entry_id == e1).map(|b| b.block_start).collect();
        assert_eq!(slots, [iso("09:00:00"), iso("09:10:00")]);
        let view = tr.view();
        assert_eq!((user_name(&view), view.pending), (Some("Sara"), 0));
        assert!(!view.timer.is_running());
        assert!(h.files_starting("outbox.prev-").is_empty());
    });
}

#[test]
fn a_set_aside_that_fails_half_way_leaves_a_working_queue_and_both_people_can_sign_in() {
    scenario(async |h| {
        h.allow_logs(&[MOVED, Line::Starting("Sign-in failed")]);
        let tr = h.boot().await;
        refuse(&h.api.upsert_entry, offline());
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:02:00").await;
        tr.sign_out().await.unwrap();
        let kept = tr.view().pending;
        assert!(kept > 0);

        // Noa's sign-in can't set Sara's queue aside: the disk is full.
        h.server.takes_entries(&h.api);
        give(&h.api.me, noa());
        h.disk.before_write(|path, _| if path.contains("outbox.prev-") { FsAnswer::Fail(disk_full()) } else { FsAnswer::Go });
        assert_eq!(code(h.sign_in_as(&tr, NOA).await), BridgeErrorCode::Generic);
        h.disk.write_freely();
        assert!(!tr.view().signed_in);
        assert_eq!(tr.view().pending, kept);
        assert_eq!(h.server.entries.get(&e1), None); // nothing of Sara's went out under Noa's key

        // Sara can still sign in, and her queue goes out.
        give(&h.api.me, sara());
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        assert_eq!(h.server.entries.get(&e1).unwrap().ended_at, Some(iso("09:02:00")));
        assert_eq!(tr.view().pending, 0);

        // The other half: the set-aside file is written, but outbox.json can't be removed (locked).
        refuse(&h.api.upsert_entry, offline());
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        tr.sign_out().await.unwrap();
        h.server.takes_entries(&h.api);
        give(&h.api.me, noa());
        h.disk.locked_file.set(Some("outbox.json"));
        assert!(h.sign_in_as(&tr, NOA).await.is_err());
        h.disk.locked_file.set(None);
        assert!(!tr.view().signed_in);
        assert!(tr.view().pending > 0);
        // Noa tries again: it works, and Sara's changes wait for her (once each, from two set-aside copies).
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        h.settle().await;
        assert_eq!((user_name(&tr.view()), tr.view().pending), (Some("Noa"), 0));
        tr.sign_out().await.unwrap();
        give(&h.api.me, sara());
        let sent = h.api.upsert_entry.count();
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        assert_eq!(tr.view().pending, 0);
        assert_eq!(h.api.upsert_entry.count() - sent, 2); // the start and the stop, once
        assert!(h.files_starting("outbox.prev-").is_empty());
    });
}

#[test]
fn a_queue_set_aside_for_another_server_stays_aside() {
    scenario(async |h| {
        h.allow_logs(&[MOVED, Line::Holding("set aside for another server")]);
        let tr = h.boot().await;
        refuse(&h.api.upsert_entry, offline());
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        tr.sign_out().await.unwrap();
        h.server.takes_entries(&h.api);
        give(&h.api.me, noa());
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        tr.sign_out().await.unwrap();
        // Changed while nothing was waiting for this server any more.
        assert_eq!(tr.set_server_url(Some("https://other.example.com")).await, Ok(()));
        give(&h.api.me, sara());
        let sent = h.api.upsert_entry.count();
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        assert_eq!(h.api.upsert_entry.count(), sent);
        assert_eq!(h.files_starting(&format!("outbox.prev-{U1}-")).len(), 1);
    });
}

#[test]
fn a_failed_sign_in_returns_a_translated_error() {
    scenario(async |h| {
        let tr = h.start().await;
        refuse(&h.api.device_code, api_error(401, "unauthorized"));
        let unconfirmed = failure(BridgeErrorCode::Unauthorized, "The sign-in couldn't be confirmed. Try again.");
        assert_eq!(h.sign_in_as(&tr, SARA).await, unconfirmed);
        refuse(&h.api.device_code, offline());
        assert!(h.sign_in_as(&tr, SARA).await.is_err());
        assert!(!tr.view().signed_in);
        assert_eq!(h.tokens.value(), None);
    });
}
