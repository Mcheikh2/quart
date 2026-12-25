//! `Tracker: sleep and idle` (tracker.test.ts).

mod common;

use std::collections::HashSet;
use std::rc::Rc;
use std::time::Duration;

use common::*;
use quart_core::api::RunningEntryResponse;
use quart_core::bridge::IdleResolution;
use quart_core::outbox::OpPayload;
use quart_core::ports::PowerEvent;
use quart_core::testing::Gate;
use quart_tracker::Tracker;

#[test]
fn suspend_and_resume_leave_the_sleep_out_and_ask_about_it() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:03:00").await;
        h.power.send(PowerEvent::Suspend);
        h.settle().await;
        assert!(!h.hook.is_active());
        h.time.sleep(17 * MIN);
        h.power.send(PowerEvent::Resume);
        h.settle().await;
        assert_eq!(idle_since(&tr), Some(iso("09:03:00")));
        assert!(!h.hook.is_active());
        // The 09:00 block ended during the sleep, but the idle decision is pending.
        assert_ne!(h.last_block("09:00:00").map(|b| b.tracked_seconds), Some(600));

        h.until("09:21:00").await;
        tr.resolve_idle(IdleResolution::Keep).await.unwrap();
        assert_eq!(idle_since(&tr), None);
        assert!(h.hook.is_active());
        h.work_until("09:30:30").await;
        tr.stop().await.unwrap();
        h.settle().await;

        let first = h.last_block("09:00:00").unwrap();
        assert_eq!((first.tracked_seconds, first.idle_seconds), (180, 0));
        assert_eq!(h.last_block("09:10:00"), None);
        let third = h.last_block("09:20:00").unwrap();
        assert_eq!((third.tracked_seconds, third.idle_seconds), (600, 60));
        // Keep: the entry runs on through the sleep; only the person's stop closes it.
        let ends: Vec<_> = h.upserts().into_iter().map(|u| u.ended_at).collect();
        assert_eq!(ends, [None, Some(iso("09:30:30"))]);
    });
}

#[test]
fn a_short_sleep_is_never_counted_and_asks_nothing() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:03:00").await;
        h.power.send(PowerEvent::Suspend);
        h.time.sleep(2 * MIN);
        h.power.send(PowerEvent::Resume);
        h.settle().await;
        assert_eq!(idle_since(&tr), None);
        assert!(h.hook.is_active());
        h.work_until("09:10:30").await;
        assert_eq!(h.last_block("09:00:00").unwrap().tracked_seconds, 480);
    });
}

#[test]
fn a_clock_jump_without_power_events_is_treated_as_a_sleep() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:03:00").await;
        // Shorter than idleMinutes, so only the jump detection keeps it out of the tracked time.
        h.time.sleep(2 * MIN);
        h.work_until("09:10:30").await;
        assert_eq!(idle_since(&tr), None);
        // Not counted from the last tick before (09:03:00) to the first late one (09:05:01).
        assert_eq!(h.last_block("09:00:00").unwrap().tracked_seconds, 479);

        h.time.sleep(20 * MIN);
        h.time.advance(SEC).await;
        assert_eq!(idle_since(&tr), Some(iso("09:10:30")));
        assert!(!h.hook.is_active());
    });
}

#[test]
fn discard_continue_stops_at_the_idle_start_and_starts_a_new_entry() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, Some(K1)).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:03:00").await;
        h.until("09:08:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:03:00")));
        h.until("09:12:00").await;
        // Not complete-flushed while the decision is pending: a later stop can't fix it.
        assert!(h.last_block("09:00:00").map_or(0, |b| b.tracked_seconds) < 600);

        tr.resolve_idle(IdleResolution::DiscardContinue).await.unwrap();
        h.settle().await;
        let timer = running(&tr);
        assert_eq!((timer.project_id.as_str(), timer.task_id.as_deref()), (P1, Some(K1)));
        assert_eq!(timer.started_at, iso("09:12:00"));
        let e2 = timer.entry_id;
        assert_ne!(e2, e1);
        let sent = h.upserts();
        assert_eq!(sent.len(), 3);
        assert_eq!((&sent[0].id, &sent[0].started_at, &sent[0].ended_at), (&e1, &iso("09:00:00"), &None));
        assert_eq!((&sent[1].id, &sent[1].ended_at), (&e1, &Some(iso("09:03:00"))));
        assert_eq!((&sent[2].id, &sent[2].started_at, &sent[2].ended_at), (&e2, &iso("09:12:00"), &None));
        assert_eq!((sent[2].project_id.as_str(), sent[2].task_id.as_deref()), (P1, Some(K1)));
        let first = h.last_block("09:00:00").unwrap();
        assert_eq!((&first.entry_id, first.tracked_seconds), (&e1, 180));
        // The 09:05 shot fell inside the discarded span: never uploaded, its files deleted.
        assert_eq!(*h.capture_calls.borrow(), [at("09:05:00")]);
        assert!(h.server.shot_calls.borrow().is_empty());
        assert!(h.shot_files().is_empty());

        h.work_until("09:20:30").await;
        let second = h.last_block("09:10:00").unwrap();
        assert_eq!((&second.entry_id, second.tracked_seconds), (&e2, 480));
    });
}

#[test]
fn discard_stop_stops_at_the_idle_start() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:02:00").await;
        h.until("09:09:00").await;
        tr.resolve_idle(IdleResolution::DiscardStop).await.unwrap();
        h.settle().await;
        assert!(!is_running(&tr));
        assert!(!h.hook.is_active());
        let ends: Vec<_> = h.upserts().into_iter().map(|u| u.ended_at).collect();
        assert_eq!(ends, [None, Some(iso("09:02:00"))]);
        assert_eq!(h.last_block("09:00:00").unwrap().tracked_seconds, 120);
    });
}

#[test]
fn a_switch_while_the_prompt_is_open_stops_at_the_idle_start_first_and_a_failure_keeps_the_prompt() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:01:00").await;
        h.until("09:06:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        h.disk.fail_outbox_writes.set(true);
        let refused = tr.switch_to(P2, None).await.unwrap_err();
        assert!(refused.to_string().contains("disk full"), "{refused}");
        h.disk.fail_outbox_writes.set(false);
        // Nothing could be written: the question stays open, nothing is sensed, the old entry runs.
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        assert_eq!(running_id(&tr), e1);
        assert!(!h.hook.is_active());

        h.until("09:07:00").await;
        tr.switch_to(P2, None).await.unwrap();
        h.settle().await;
        assert_eq!(idle_since(&tr), None);
        let timer = running(&tr);
        assert_eq!((timer.project_id.as_str(), timer.started_at), (P2, iso("09:07:00")));
        let sent: Vec<_> = h.upserts().into_iter().map(|u| (u.id == e1, u.project_id, u.ended_at)).collect();
        assert_eq!(
            sent,
            [(true, P1.to_owned(), None), (true, P1.to_owned(), Some(iso("09:01:00"))), (false, P2.to_owned(), None)]
        );
        assert!(h.hook.is_active());
        // The 09:05 shot fell in the discarded span.
        assert!(h.server.shot_calls.borrow().is_empty());
    });
}

#[test]
fn an_adopted_tail_while_the_prompt_is_open_keeps_it_open_and_sensing_off() {
    scenario(async |h| {
        let tr = h.boot().await;
        // A deletion on the web cut [09:10, 09:20) out of the entry: it ends at 09:10, its tail runs from 09:20.
        let tail = entry(E9, P1, "09:20:00", None);
        refuse(&h.api.upsert_entry, api_error(503, "unavailable"));
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:01:00").await;
        h.until("09:21:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        // The queued start is finally answered "closed"; the server's tail is adopted
        // (the entry reconciled and the running one adopted in one batch).
        h.api.upsert_entry.answer(|(id, body)| Ok(ended(stored(&id, &body), "09:10:00")));
        give(&h.api.running, RunningEntryResponse { entry: Some(tail) });
        h.until("09:28:00").await;
        assert_eq!(running_id(&tr), E9);
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        assert!(!h.hook.is_active());
        assert_eq!(h.hook.starts(), 1);
        assert!(h.upserts().iter().all(|u| u.ended_at.is_none()));

        // The question is still the person's: keep counts the span under the adopted entry.
        tr.resolve_idle(IdleResolution::Keep).await.unwrap();
        assert!(h.hook.is_active());
        assert_eq!(running_id(&tr), E9);
    });
}

/// An unanswered prompt, then `end`: the entry stops at the idle start, and the held shots go.
fn an_unanswered_prompt_is_discarded(end: impl AsyncFnOnce(&Harness, &Rc<Tracker>)) {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:02:00").await;
        h.until("09:07:30").await;
        assert_eq!(idle_since(&tr), Some(iso("09:02:00")));
        assert_eq!(*h.capture_calls.borrow(), [at("09:05:00")]); // held: taken in the idle span
        end(&h, &tr).await;
        h.settle().await;
        let sent = h.upserts().into_iter().filter_map(|u| u.ended_at);
        let queued = h.queued_entries().await.into_iter().filter_map(|(_, body)| body.ended_at);
        let stops: HashSet<String> = sent.chain(queued).collect();
        assert_eq!(stops, HashSet::from([iso("09:02:00")]));
        assert_eq!(idle_since(&tr), None);
        assert!(h.server.shot_calls.borrow().is_empty());
        assert!(h.shot_files().is_empty());
    });
}

#[test]
fn an_unanswered_prompt_is_discarded_on_quit() {
    an_unanswered_prompt_is_discarded(async |_, tr| tr.shutdown(Duration::from_secs(3)).await);
}

#[test]
fn an_unanswered_prompt_is_discarded_on_sign_out() {
    an_unanswered_prompt_is_discarded(async |_, tr| tr.sign_out().await.unwrap());
}

#[test]
fn an_unanswered_prompt_is_discarded_on_a_401() {
    an_unanswered_prompt_is_discarded(async |h, _| {
        refuse(&h.api.heartbeat, api_error(401, "unauthorized"));
        h.until("09:08:00").await;
    });
}

#[test]
fn a_session_end_queues_the_stop_at_that_instant_and_the_open_block_once() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:07:30").await;
        // The network hangs: a session that ends now can't wait for it, the queue must hold it all.
        let hang = Gate::default();
        h.api.upsert_entry.answer_async(hang.then(|_| Err(offline())));
        h.api.upload_blocks.answer_async(hang.then(|_| Err(offline())));
        // Windows asks, then ends the session while the first shutdown still runs.
        let first = tr.shutdown(Duration::ZERO);
        let again = tr.shutdown(Duration::ZERO);
        // The second call is the same run: once it is over, so is everything.
        soon("the shutdown", again).await;
        assert_eq!(h.time.active(), 0);
        soon("the first shutdown", first).await;
        hang.open();
        let stops: Vec<_> = h.queued_entries().await.into_iter().map(|(id, body)| (id, body.ended_at)).collect();
        assert_eq!(stops, [(e1, Some(iso("09:07:30")))]);
        let blocks: Vec<_> = h
            .queued()
            .await
            .into_iter()
            .filter_map(|op| match op.payload {
                OpPayload::Blocks { blocks } => Some(blocks),
                _ => None,
            })
            .flatten()
            .map(|b| (b.block_start, b.tracked_seconds))
            .collect();
        assert_eq!(blocks, [(iso("09:00:00"), 450)]);
        assert!(!h.hook.is_active());
        assert_eq!(h.time.active(), 0);
    });
}

#[test]
fn nothing_is_recorded_after_the_stop_press_even_while_the_stop_is_being_written() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:04:59").await;
        let pressed = tr.stop(); // the outbox write is still in flight below
        assert!(!h.hook.is_active());
        let samples = h.sample_calls.borrow().len();
        h.time.advance(SEC).await; // 09:05:00: a planned shot and a sample tick
        pressed.await.unwrap();
        h.settle().await;
        assert!(h.capture_calls.borrow().is_empty());
        assert_eq!(h.sample_calls.borrow().len(), samples);
        assert_eq!(h.last_block("09:00:00").unwrap().tracked_seconds, 299);
    });
}

#[test]
fn keep_counts_idle_seconds() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:02:00").await;
        h.until("09:07:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:02:00")));
        h.until("09:08:00").await;
        tr.resolve_idle(IdleResolution::Keep).await.unwrap();
        h.work_until("09:10:30").await;

        let b = h.last_block("09:00:00").unwrap();
        assert_eq!((b.tracked_seconds, b.idle_seconds), (600, 360));
        // Input each second 09:00:01–09:02:00 and 09:08:01–09:09:59.
        assert_eq!(b.active_seconds, 239);
        let ends: Vec<_> = h.upserts().into_iter().map(|u| u.ended_at).collect();
        assert_eq!(ends, [None]);
        // The 09:05 shot was kept with the time.
        let taken: Vec<_> = h.server.shot_calls.borrow().iter().map(|c| c.request.taken_at.clone()).collect();
        assert_eq!(taken, [iso("09:05:00")]);
    });
}

#[test]
fn a_restart_after_a_long_gap_while_running_asks_from_the_last_sign_of_life() {
    scenario(async |h| {
        let first = h.boot().await;
        first.start_timer(P1, None).await.unwrap();
        h.work_until("09:04:30").await;
        first.dispose(); // killed: no stop, no shutdown
        h.time.sleep(40 * MIN);

        let tr = h.start().await;
        assert!(tr.view().signed_in);
        assert!(is_running(&tr));
        assert_eq!(idle_since(&tr), Some(iso("09:04:00")));
        assert!(!h.hook.is_active());
    });
}
