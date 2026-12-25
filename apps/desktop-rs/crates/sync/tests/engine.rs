//! The sync engine (`apps/desktop/test/sync-engine.test.ts`): order, retries, pauses, and entries.

mod common {
    pub mod engine;
}

use std::cell::{Cell, RefCell};
use std::io;
use std::rc::Rc;

use common::engine::*;
use quart_core::api::*;
use quart_core::errors::ClientError;
use quart_core::events::{DropReason, SyncEvent, TickResult};
use quart_core::outbox::{OpPayload, OutboxOp};
use quart_core::testing::{FsAnswer, FsCall, Gate, run, yield_all};
use quart_core::time::{DAY_MS, MINUTE_MS, iso};
use quart_sync::{EngineDeps, SyncEngine, backoff_ms};

use TickResult::{Backoff, Idle, Paused, Progress};

fn offline() -> ClientError {
    ClientError::network("offline")
}

fn dropped(reason: DropReason) -> SyncEvent {
    SyncEvent::Dropped { reason, count: 1 }
}

fn adopted(stale: &str, entry: Option<EntryDto>, stale_entry: Option<EntryDto>) -> SyncEvent {
    SyncEvent::RunningAdopted { stale_entry_id: stale.into(), entry, stale_entry }
}

fn entry_id(op: &OutboxOp) -> &str {
    match &op.payload {
        OpPayload::Entry { entry_id, .. } => entry_id,
        other => panic!("not an entry: {other:?}"),
    }
}

#[test]
fn the_backoff_doubles_up_to_five_minutes() {
    assert_eq!(
        [0, 1, 2, 8, 9, 63, 64, u32::MAX].map(backoff_ms),
        [1_000, 2_000, 4_000, 256_000, 300_000, 300_000, 300_000, 300_000]
    );
}

#[test]
fn the_outbox_survives_a_restart_and_is_sent_in_order() {
    run(async {
        let api = server();
        let first = Rig::new(api.clone()).await;
        first.enqueue(entry_op("op-1", E1, upsert())).await;
        first.enqueue(blocks_op("op-2", vec![block(E1, "09:00")])).await;
        first.enqueue(entry_op("op-3", E1, until("09:30"))).await;
        // The app is killed here; the next launch opens the same file.
        let rig = Rig::open(first.fs.clone(), first.time.clone(), api.clone()).await;
        let order = Rc::<RefCell<Vec<String>>>::default();
        let (entries, blocks) = (order.clone(), order.clone());
        api.upsert_entry.answer(move |(id, body)| {
            entries.borrow_mut().push(format!("entry {}", body.ended_at.as_deref().unwrap_or("running")));
            Ok(dto(&id, body))
        });
        api.upload_blocks.answer(move |sent| {
            blocks.borrow_mut().push(format!("blocks {}", sent.len()));
            Ok(BlocksUploadResponse { accepted: 1, rejected: Vec::new() })
        });
        let results = [rig.tick().await, rig.tick().await, rig.tick().await, rig.tick().await];
        assert_eq!(results, [Progress, Progress, Progress, Idle]);
        assert_eq!(*order.borrow(), ["entry running".to_owned(), "blocks 1".into(), format!("entry {}", at("09:30"))]);
        assert_eq!(rig.outbox.size(), 0);
        // Nothing is sent twice after another restart.
        assert_eq!(reopen(&rig.fs).await.size(), 0);
    });
}

#[test]
fn a_network_error_backs_off_exponentially_and_caps_at_300_s() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        rig.enqueue(entry_op("b", E2, from("09:30"))).await;
        api.upsert_entry.answer(|_| Err(offline()));
        let mut delays = Vec::new();
        for _ in 0..12 {
            assert_eq!(rig.tick().await, Backoff);
            let next = rig.head().due_at();
            delays.push((next - rig.time.now()) / 1000);
            // Not due yet: nothing is sent, and the op behind it waits too.
            rig.time.set(next - 1);
            assert_eq!(rig.tick().await, Backoff);
            rig.time.set(next);
        }
        assert_eq!(delays, [1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300]);
        assert_eq!(api.upsert_entry.count(), 12);
        assert!(api.upsert_entry.calls().iter().all(|(id, _)| id == E1));
        assert_eq!(rig.head().attempts, 12);

        api.upsert_entry.answer(|(id, body)| Ok(dto(&id, body)));
        assert_eq!(rig.tick().await, Progress);
        // Backoff belongs to the head op: the next one goes at once.
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_5xx_a_408_and_a_429_back_off_and_the_op_is_kept() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        for (status, code) in
            [(500, "unknown"), (503, "unknown"), (408, "unknown"), (429, "unknown"), (500, "internal"), (429, "rate_limited")]
        {
            api.upsert_entry.once(move |_| Err(ClientError::api(status, code)));
            assert_eq!(rig.tick().await, Backoff);
            rig.wait_for_retry();
        }
        assert_eq!(rig.head().attempts, 6);
        assert_eq!(rig.events(), []);
    });
}

#[test]
fn a_4xx_that_did_not_come_from_our_api_backs_off_and_the_op_is_kept() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        rig.enqueue(blocks_op("b", vec![block(E1, "09:40")])).await;
        // A CDN/WAF 403, an edge HTML 404, a proxy 407, a gateway 422 page: none of them is a verdict.
        for status in [403, 404, 407, 422] {
            api.upsert_entry.once(move |_| Err(ClientError::api(status, "unknown")));
            assert_eq!(rig.tick().await, Backoff);
            rig.wait_for_retry();
        }
        // Same during a reconciliation: an edge 404 for get_entry isn't "the entry doesn't exist".
        api.upsert_entry.once(|_| Err(ClientError::api(409, "entry_closed")));
        api.get_entry.once(|_| Err(ClientError::api(404, "unknown")));
        assert_eq!(rig.tick().await, Backoff);
        rig.wait_for_retry();
        assert_eq!((rig.ids(), rig.head().attempts), (vec!["a".to_owned(), "b".into()], 5));
        assert_eq!(rig.events(), []);
        // Once the path is clear, it goes out.
        assert_eq!([rig.tick().await, rig.tick().await], [Progress, Progress]);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn wake_lets_the_next_tick_retry_the_head_op_at_once() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.engine.wake(); // nothing queued: harmless
        assert_eq!(rig.tick().await, Idle);
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.answer(|_| Err(offline()));
        for _ in 0..6 {
            assert_eq!(rig.tick().await, Backoff);
            rig.wait_for_retry();
        }
        assert_eq!(rig.tick().await, Backoff); // waits 64 s now
        assert_eq!(api.upsert_entry.count(), 7);
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!(api.upsert_entry.count(), 7); // not due: nothing sent

        // The network is back (or the machine resumed): the tracker wakes the engine.
        api.upsert_entry.answer(|(id, body)| Ok(dto(&id, body)));
        rig.engine.wake();
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(api.upsert_entry.count(), 8);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_wake_is_for_one_op_only() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.answer(|_| Err(offline()));
        assert_eq!(rig.tick().await, Backoff);
        rig.engine.wake();
        assert_eq!([rig.tick().await, rig.tick().await], [Backoff, Backoff]);
        assert_eq!((api.upsert_entry.count(), rig.head().attempts), (2, 2));
    });
}

#[test]
fn wake_does_not_lift_a_pause() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.once(|_| Err(ClientError::api(401, "unauthorized")));
        assert_eq!(rig.tick().await, Paused);
        rig.engine.wake();
        assert_eq!(rig.tick().await, Paused);
        assert_eq!(api.upsert_entry.count(), 1);
    });
}

#[test]
fn an_unexpected_answer_is_retried_never_taken_as_success() {
    run(async {
        let unexpected = || ClientError::network("Unexpected answer from the server");
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("a", vec![block(E1, "09:40")])).await;
        rig.enqueue(entry_op("b", E1, upsert())).await;
        api.upload_blocks.once(move |_| Err(unexpected()));
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!(rig.outbox.size(), 2);
        rig.outbox.ack("a", &[]).await.unwrap();
        api.upsert_entry.once(move |_| Err(unexpected()));
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!((rig.head().id.as_str(), rig.head().attempts), ("b", 1));
        assert_eq!(rig.events(), []);
    });
}

#[test]
fn a_clock_moved_back_never_strands_the_head_op_behind_a_far_away_retry() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.once(|_| Err(offline()));
        assert_eq!(rig.tick().await, Backoff);
        rig.time.set(rig.time.now() - DAY_MS);
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn ticks_asked_for_together_send_the_head_op_once() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        let (a, b) = (rig.engine.tick(), rig.engine.tick());
        assert_eq!([b.await.unwrap(), a.await.unwrap()], [Progress, Progress]);
        assert_eq!(api.upsert_entry.count(), 1);
        assert_eq!(rig.tick().await, Idle);
    });
}

#[test]
fn a_tick_goes_on_when_its_caller_stops_waiting() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        let gate = Gate::default();
        api.upsert_entry.once_async(gate.then(|(id, body): (String, EntryUpsert)| Ok(dto(&id, body))));
        let mut tick = rig.engine.tick();
        assert!(tokio::time::timeout(std::time::Duration::from_millis(10), &mut tick).await.is_err());
        drop(tick);
        // Asked again meanwhile: the same run.
        let again = rig.engine.tick();
        gate.open();
        yield_all().await;
        assert_eq!((api.upsert_entry.count(), rig.outbox.size()), (1, 0));
        assert_eq!(again.await.unwrap(), Progress);
    });
}

#[test]
fn an_op_queued_while_a_request_is_in_flight_survives_its_answer() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("a", vec![block(E1, "09:40"), block(E1, "09:50")])).await;
        rig.enqueue(blocks_op("b", vec![block(E1, "10:00")])).await;
        let gate = Gate::default();
        let refused = BlockRejection { index: 1, code: BlockRejectionCode::Validation };
        api.upload_blocks.once_async(gate.then(move |_| Ok(BlocksUploadResponse { accepted: 1, rejected: vec![refused] })));
        let tick = rig.engine.tick();
        yield_all().await;
        // The person deletes the 10:00 slot, and stops.
        rig.outbox.edit(|ops| ops.iter().filter(|o| o.id != "b").cloned().collect(), &[]).await.unwrap();
        rig.enqueue(entry_op("stop", E1, until("10:00"))).await;
        gate.open();
        assert_eq!(tick.await.unwrap(), Backoff);
        assert_eq!(rig.ids(), ["a", "stop"]);
        assert_eq!(rig.blocks(0), [pair(E1, "09:50")]);
    });
}

#[test]
fn a_refusal_of_a_request_sent_before_resume_does_not_pause_the_engine_again() {
    run(async {
        for (status, code) in [(401, "unauthorized"), (403, "company_read_only")] {
            let api = server();
            let rig = Rig::new(api.clone()).await;
            rig.enqueue(entry_op("a", E1, upsert())).await;
            let gate = Gate::default();
            api.upsert_entry.once_async(gate.then(move |_| Err(ClientError::api(status, code))));
            let sent = rig.engine.tick(); // under the session that is ending
            yield_all().await;
            assert_eq!(api.upsert_entry.count(), 1);
            rig.engine.resume(); // a new sign-in (or the company can write again)
            gate.open();
            assert_eq!(sent.await.unwrap(), Backoff);
            assert_eq!((rig.events(), rig.head().attempts), (vec![], 0));
            // Still running: the op goes out again at once, under the new session.
            assert_eq!(rig.tick().await, Progress);
            assert_eq!(rig.outbox.size(), 0);
        }
    });
}

#[test]
fn a_tick_belongs_to_the_session_it_was_asked_in() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.once(|_| Err(ClientError::api(401, "unauthorized")));
        let sent = rig.engine.tick();
        rig.engine.resume(); // before the tick's task had its first turn
        assert_eq!(sent.await.unwrap(), Backoff);
        assert_eq!(rig.events(), []);
    });
}

/* ---------- the disk ---------- */

/// The next `count` writes fail.
fn fail_writes(rig: &Rig, count: usize) {
    let left = Cell::new(count);
    rig.fs.intercept(move |call| match call {
        FsCall::Write { .. } if left.get() > 0 => {
            left.set(left.get() - 1);
            FsAnswer::Fail(io::Error::other("disk full"))
        }
        _ => FsAnswer::Go,
    });
}

#[test]
fn a_drop_that_cannot_be_written_is_reported_only_once_it_is() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.answer(|_| Err(ClientError::api(409, "overlap")));
        fail_writes(&rig, 1);
        assert_eq!(rig.engine.tick().await.unwrap_err().to_string(), "Outbox: disk full");
        assert_eq!((rig.events(), rig.head().attempts), (vec![], 0));
        rig.fs.stop_intercepting();
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Overlap)]);
    });
}

#[test]
fn an_accepted_op_whose_ack_cannot_be_written_waits_for_a_retry() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        fail_writes(&rig, 1); // the ack; the date of its retry can be written
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!((rig.events(), rig.head().attempts), (vec![], 1));
        assert!(!rig.outbox.is_entry_accepted(E1));
        rig.wait_for_retry();
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_tick_that_failed_leaves_the_engine_free_for_the_next() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        fail_writes(&rig, usize::MAX);
        let (one, other) = (rig.engine.tick(), rig.engine.tick());
        assert_eq!(one.await.unwrap_err().to_string(), "Outbox: disk full");
        assert!(other.await.is_err());
        assert_eq!(api.upsert_entry.count(), 1);
        rig.fs.stop_intercepting();
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn events_come_once_the_outbox_holds_their_change_and_may_call_the_engine() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.once(|_| Err(ClientError::api(409, "overlap")));
        let engine = Rc::<RefCell<Option<Rc<SyncEngine>>>>::default();
        let seen = Rc::<RefCell<Vec<usize>>>::default();
        let (from_event, sizes, outbox) = (engine.clone(), seen.clone(), rig.outbox.clone());
        let listening = SyncEngine::new(EngineDeps {
            outbox: rig.outbox.clone(),
            client: api.clone(),
            clock: Rc::new(rig.time.clone()),
            fs: rig.fs.clone(),
            on_event: Rc::new(move |_| {
                sizes.borrow_mut().push(outbox.size());
                let engine = from_event.borrow().clone().unwrap();
                engine.wake();
                engine.resume();
                drop(engine.tick());
            }),
        });
        engine.replace(Some(listening.clone()));
        assert_eq!(listening.tick().await.unwrap(), Progress);
        assert_eq!(*seen.borrow(), [0]);
        engine.replace(None);
    });
}

/* ---------- entries ---------- */

#[test]
fn entry_closed_drops_the_op_and_reconciles() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, until("09:50"))).await;
        rig.enqueue(entry_op("b", E3, from("09:50"))).await;
        let (stored, running) = (dto(E1, until("09:30")), dto(E2, from("09:40")));
        let (stored_too, running_too) = (stored.clone(), running.clone());
        api.upsert_entry.once(|_| Err(ClientError::api(409, "entry_closed")));
        api.get_entry.once(move |_| Ok(stored_too.clone()));
        api.running.once(move |()| Ok(RunningEntryResponse { entry: Some(running_too.clone()) }));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(api.get_entry.calls(), [E1]);
        assert_eq!(
            rig.events(),
            [
                dropped(DropReason::EntryClosed),
                SyncEvent::EntryReconciled { entry: stored.clone() },
                adopted(E1, Some(running), Some(stored)),
            ]
        );
        assert_eq!(rig.ids(), ["b"]);
        assert_eq!(entry_id(&rig.head()), E3);
        // Both are held by the server: later ops for them are never backfill-dropped.
        assert!(rig.outbox.is_entry_accepted(E1) && rig.outbox.is_entry_accepted(E2));
    });
}

#[test]
fn a_closed_answer_to_a_running_upsert_reconciles_like_entry_closed() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        // A new project for the running entry.
        rig.enqueue(entry_op("a", E1, EntryUpsert { project_id: E3.into(), ..upsert() })).await;
        let stored = dto(E1, until("09:30"));
        let answer = stored.clone();
        api.upsert_entry.once(move |_| Ok(answer.clone()));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!((api.get_entry.count(), api.running.count()), (0, 1));
        assert_eq!(
            rig.events(),
            [
                dropped(DropReason::EntryClosed),
                SyncEvent::EntryReconciled { entry: stored.clone() },
                adopted(E1, None, Some(stored)),
            ]
        );
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_closed_answer_to_a_stop_is_a_plain_success() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, until("09:30"))).await;
        assert_eq!(rig.tick().await, Progress);
        assert_eq!((api.running.count(), rig.events(), rig.outbox.size()), (0, vec![], 0));
    });
}

#[test]
fn a_422_on_its_own_entry_drops_the_op_and_adopts_the_running_entry() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, until("09:50"))).await;
        // A screenshot deletion trimmed the running entry at its start: the old start is refused.
        let trimmed = dto(E1, from("09:10"));
        let (stored, running) = (trimmed.clone(), trimmed.clone());
        api.upsert_entry.once(|_| Err(ClientError::api(422, "validation")));
        api.get_entry.once(move |_| Ok(stored.clone()));
        api.running.once(move |()| Ok(RunningEntryResponse { entry: Some(running.clone()) }));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(
            rig.events(),
            [
                dropped(DropReason::Validation),
                SyncEvent::EntryReconciled { entry: trimmed.clone() },
                adopted(E1, Some(trimmed.clone()), Some(trimmed)),
            ]
        );
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_422_for_an_entry_the_server_never_stored_still_adopts_the_running_state() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.once(|_| Err(ClientError::api(422, "validation")));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation), adopted(E1, None, None)]);
    });
}

#[test]
fn a_failed_reconciliation_request_keeps_the_op_for_a_retry() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, until("09:50"))).await;
        api.upsert_entry.once(|_| Err(ClientError::api(409, "entry_closed")));
        api.running.once(|()| Err(offline()));
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!(rig.events(), []);
        assert_eq!((entry_id(&rig.head()), rig.head().attempts), (E1, 1));
    });
}

#[test]
fn an_overlap_drops_the_op_and_reports_it() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.once(|_| Err(ClientError::api(409, "overlap")));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Overlap)]);
        assert_eq!((api.running.count(), rig.outbox.size()), (0, 0));
    });
}

#[test]
fn a_stop_of_an_entry_the_server_accepted_is_sent_even_8_days_after_its_start() {
    run(async {
        let first = Rig::new(server()).await;
        let started_at = minutes_before(first.time.now(), 60);
        first.enqueue(entry_op("a", E1, EntryUpsert { started_at: started_at.clone(), ..upsert() })).await;
        assert_eq!(first.tick().await, Progress);
        // The machine slept for 8 days; the app restarts and the timer is stopped.
        first.time.set(first.time.now() + 8 * DAY_MS);
        let api = server();
        let rig = Rig::open(first.fs.clone(), first.time.clone(), api.clone()).await;
        assert!(rig.outbox.is_entry_accepted(E1));
        let ended_at = Some(iso(rig.time.now()));
        rig.enqueue(entry_op("b", E1, EntryUpsert { started_at, ended_at, ..upsert() })).await;
        assert_eq!(rig.tick().await, Progress);
        // The server clamps it at 24 h.
        assert_eq!((api.upsert_entry.count(), rig.events(), rig.outbox.size()), (1, vec![], 0));
    });
}

#[test]
fn entries_the_server_never_accepted_older_than_the_backfill_window_are_dropped_with_a_notice() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        let now = rig.time.now();
        let started = |ms: i64| EntryUpsert { started_at: iso(ms), ..upsert() };
        rig.enqueue(entry_op("a", E1, started(now - 8 * DAY_MS))).await;
        rig.enqueue(entry_op("b", E3, started(now - 7 * DAY_MS - 1))).await;
        rig.enqueue(entry_op("c", E2, started(now - 7 * DAY_MS))).await;
        assert_eq!([rig.tick().await, rig.tick().await], [Progress, Progress]);
        assert_eq!(api.upsert_entry.count(), 0);
        assert_eq!(rig.events(), [dropped(DropReason::BackfillWindow), dropped(DropReason::BackfillWindow)]);
        // Exactly 7 days back is still inside the window and goes out.
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(api.upsert_entry.calls().iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), [E2]);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_request_refused_before_it_is_sent_drops_the_op_and_is_never_retried() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, EntryUpsert { project_id: "not-an-id".into(), ..upsert() })).await;
        api.upsert_entry.once(|_| Err(ClientError::Validation("Invalid entry".into())));
        assert_eq!([rig.tick().await, rig.tick().await], [Progress, Idle]);
        assert_eq!(api.upsert_entry.count(), 1);
        assert_eq!(rig.events(), [dropped(DropReason::Validation)]);
    });
}

#[test]
fn an_unknown_4xx_drops_the_op_as_validation() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.once(|_| Err(ClientError::api(404, "not_found")));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation)]);
        assert_eq!(rig.outbox.size(), 0);
    });
}

/* ---------- pauses ---------- */

#[test]
fn a_401_pauses_sync_and_signals_signed_out_and_company_read_only_stops_tracking() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("a", E1, upsert())).await;
        api.upsert_entry.once(|_| Err(ClientError::api(401, "unauthorized")));
        assert_eq!(rig.tick().await, Paused);
        assert_eq!(rig.events(), [SyncEvent::SignedOut]);
        assert_eq!((entry_id(&rig.head()), rig.head().attempts), (E1, 0));

        // Paused: nothing is sent, however long we wait, until resume().
        rig.time.set(rig.time.now() + 60 * MINUTE_MS);
        assert_eq!(rig.tick().await, Paused);
        assert_eq!(api.upsert_entry.count(), 1);

        rig.engine.resume();
        api.upsert_entry.once(|_| Err(ClientError::api(403, "company_read_only")));
        assert_eq!(rig.tick().await, Paused);
        assert_eq!(rig.events(), [SyncEvent::SignedOut, SyncEvent::CompanyReadOnly]);
        assert_eq!(rig.tick().await, Paused);
        assert_eq!(api.upsert_entry.count(), 2);

        rig.engine.resume();
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.outbox.size(), 0);
        assert_eq!(rig.tick().await, Idle);
    });
}

#[test]
fn while_read_only_stops_of_entries_the_server_holds_still_go_out_and_everything_else_waits() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("start-E1", E1, upsert())).await;
        assert_eq!(rig.tick().await, Progress); // the server now holds E1

        rig.enqueue(blocks_op("blocks", vec![block(E1, "09:50")])).await;
        rig.enqueue(entry_op("never-held", E3, EntryUpsert { started_at: at("09:30"), ..until("09:40") })).await;
        rig.enqueue(entry_op("stop-E1", E1, until("10:00"))).await;
        api.upload_blocks.once(|_| Err(ClientError::api(403, "company_read_only")));
        assert_eq!(rig.tick().await, Paused);
        assert_eq!(rig.events(), [SyncEvent::CompanyReadOnly]);

        // The server allows a stop while read-only; holding it back would let the server timer run.
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(api.upsert_entry.calls().last(), Some(&(E1.to_owned(), until("10:00"))));
        assert_eq!(rig.ids(), ["blocks", "never-held"]);
        assert_eq!(rig.tick().await, Paused);
        assert_eq!((api.upload_blocks.count(), api.upsert_entry.count()), (1, 2));

        rig.engine.resume();
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.ids(), ["never-held"]);
    });
}

#[test]
fn while_read_only_a_stop_the_server_still_refuses_backs_off_without_a_second_notice() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("start", E1, upsert())).await;
        assert_eq!(rig.tick().await, Progress);
        rig.enqueue(blocks_op("blocks", vec![block(E1, "09:50")])).await;
        rig.enqueue(entry_op("stop", E1, until("10:00"))).await;
        api.upload_blocks.once(|_| Err(ClientError::api(403, "company_read_only")));
        assert_eq!(rig.tick().await, Paused);
        api.upsert_entry.once(|_| Err(ClientError::api(403, "company_read_only")));
        assert_eq!(rig.tick().await, Paused);
        assert_eq!(rig.events(), [SyncEvent::CompanyReadOnly]); // once
        let list = rig.outbox.list();
        assert_eq!(list.iter().find(|o| o.id == "stop").unwrap().attempts, 1);
        assert_eq!(rig.tick().await, Backoff); // the stop waits for its retry
        assert_eq!(api.upsert_entry.count(), 2);
    });
}

#[test]
fn signed_out_not_even_stops_go_out() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(entry_op("start", E1, upsert())).await;
        assert_eq!(rig.tick().await, Progress);
        rig.enqueue(blocks_op("blocks", vec![block(E1, "09:50")])).await;
        rig.enqueue(entry_op("stop", E1, until("10:00"))).await;
        api.upload_blocks.once(|_| Err(ClientError::api(401, "unauthorized")));
        assert_eq!([rig.tick().await, rig.tick().await], [Paused, Paused]);
        assert_eq!(api.upsert_entry.count(), 1);
    });
}
