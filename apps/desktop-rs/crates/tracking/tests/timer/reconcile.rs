//! Comparing with the server, without holding anything up while it answers.

use quart_core::errors::ClientError;
use quart_core::testing::{Gate, run, yield_all};
use quart_core::timer_state::{OtherDevice, Stopped, TimerState};

use crate::common::*;

#[test]
fn a_timer_running_elsewhere_or_closed_elsewhere_is_seen() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        w.server_runs(Some(by_extension(dto(E2))));
        assert_eq!(t.reconcile().await.unwrap(), stopped_with(OtherDevice::Elsewhere));
        // The same entry: keep.
        let r = w.timer(e1_running()).await;
        w.server_runs(Some(dto(E1)));
        assert_eq!(r.reconcile().await.unwrap(), e1_running());
        // The server runs nothing: the entry was closed elsewhere.
        w.server_runs(None);
        w.server_stores(ended(E1, "09:40"));
        assert_eq!(r.reconcile().await.unwrap(), stopped());
    });
}

#[test]
fn the_other_device_is_forgotten_once_the_server_runs_nothing() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped_with(OtherDevice::Elsewhere)).await;
        w.server_runs(None);
        assert_eq!(t.reconcile().await.unwrap(), stopped());
    });
}

#[test]
fn a_stop_that_was_sent_is_forgotten_once_the_server_runs_nothing() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        t.stop(Some(ms("09:30"))).await.unwrap();
        w.server_runs(None);
        // Still queued: kept, and nothing is saved again.
        assert_eq!(t.reconcile().await.unwrap(), stopped_by(stop_of(E1, "09:30")));
        assert_eq!(w.saved.borrow().len(), 1);
        w.outbox.ack(&w.outbox.head().unwrap().id, &[]).await.unwrap();
        assert_eq!(t.reconcile().await.unwrap(), stopped());
    });
}

#[test]
fn a_running_entry_the_server_still_runs_or_has_not_seen_yet_goes_on() {
    run(async {
        let w = World::new().await;
        let r = w.timer(e1_running()).await;
        w.server_runs(None);
        w.server_stores(dto(E1));
        assert!(r.reconcile().await.unwrap().is_running());
        w.client.get_entry.answer(|_| Err(ClientError::api(404, "not_found")));
        assert!(r.reconcile().await.unwrap().is_running());
    });
}

#[test]
fn an_entry_the_server_says_is_closed_stops_but_an_overlap_goes_on() {
    run(async {
        let w = World::new().await;
        let r = w.timer(e1_running()).await;
        w.server_runs(None);
        w.client.get_entry.answer(|_| Err(ClientError::api(409, "overlap")));
        assert!(r.reconcile().await.unwrap().is_running());
        w.client.get_entry.answer(|_| Err(ClientError::api(409, "entry_closed")));
        assert_eq!(r.reconcile().await.unwrap(), stopped());
    });
}

#[test]
fn offline_the_local_state_stays() {
    run(async {
        let w = World::new().await;
        let r = w.timer(e1_running()).await;
        w.client.running.answer(|()| Err(ClientError::network("offline")));
        assert!(r.reconcile().await.unwrap().is_running());
        w.server_runs(None);
        w.client.get_entry.answer(|_| Err(ClientError::network("offline")));
        assert!(r.reconcile().await.unwrap().is_running());
    });
}

#[test]
fn a_detached_timer_changes_nothing_any_more() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        let (seen, _guard) = listen(&t);
        let gate = Gate::default();
        w.client.running.once_async(gate.then(|()| Ok(answer(Some(by_extension(dto(E2)))))));
        // In flight when another person signs in.
        let late = t.reconcile();
        yield_all().await;
        t.detach();
        gate.open();
        late.await.unwrap();
        // timer.json is the next person's now.
        assert!(w.saved.borrow().is_empty() && seen.borrow().is_empty());
        assert_eq!(t.state(), e1_running());
    });
}

#[test]
fn a_stop_pressed_while_the_server_is_asked_is_not_held_up_and_wins() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        let gate = Gate::default();
        w.client.running.once_async(gate.then(|()| Ok(answer(None))));
        w.server_stores(dto(E1));
        w.at("09:15");
        let r = t.reconcile();
        yield_all().await;
        assert_eq!(w.client.running.count(), 1);
        // Would hang if the reconcile held the changes back.
        assert!(!t.stop(None).await.unwrap().is_running());
        w.at("09:40");
        gate.open();
        // The answer, too old, is dropped.
        assert_eq!(r.await.unwrap(), stopped_by(stop_of(E1, "09:15")));
        w.assert_last_stop(E1, "09:15");
    });
}

#[test]
fn a_change_sent_while_the_server_is_asked_does_not_look_like_another_device() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        t.stop(Some(ms("09:30"))).await.unwrap();
        let before = t.state();
        let outbox = w.outbox.clone();
        w.client.running.answer_async(move |()| {
            let outbox = outbox.clone();
            Box::pin(async move {
                // The engine sends both meanwhile.
                while let Some(op) = outbox.head() {
                    outbox.ack(&op.id, &[]).await.unwrap();
                }
                Ok(answer(Some(dto(E1))))
            })
        });
        let (seen, _guard) = listen(&t);
        assert_eq!(t.reconcile().await.unwrap(), before);
        assert_eq!((t.state(), other_device(&t.state())), (before, None));
        assert!(seen.borrow().is_empty());
    });
}

#[test]
fn a_start_takes_its_instant_when_it_is_asked_for() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        let gate = Gate::default();
        w.client.running.once_async(gate.then(|()| Ok(answer(None))));
        let r = t.reconcile();
        let s = t.start(P1, None);
        w.at("09:50");
        gate.open();
        r.await.unwrap();
        assert_eq!(s.await.unwrap(), e1_running());
    });
}

#[test]
fn entries_with_changes_still_queued_are_left_to_the_sync_engine() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        // The start is still queued: the server can't know it, whatever it runs.
        w.server_runs(Some(by_extension(dto(E3))));
        assert_eq!(t.reconcile().await.unwrap(), e1_running());
        w.server_runs(None);
        assert_eq!(t.reconcile().await.unwrap(), e1_running());
        assert_eq!(w.client.get_entry.count(), 0);
    });
}

#[test]
fn a_rejected_stop_is_not_told_again_at_each_reconcile() {
    run(async {
        let w = World::new().await;
        let stop = quart_core::timer_state::StopRef { reissued: true, ..stop_of(E1, "09:30") };
        let rejected = TimerState::Stopped(Stopped { pending_stop: Some(stop), stop_rejected: true, ..Stopped::default() });
        let t = w.timer(rejected.clone()).await;
        w.server_runs(Some(dto(E1)));
        assert_eq!(t.reconcile().await.unwrap(), rejected);
        assert!(w.queued().is_empty() && w.saved.borrow().is_empty());
    });
}
