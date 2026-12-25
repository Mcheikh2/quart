//! Start, stop, switch, the listeners and the heartbeat.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use quart_core::api::{EntryUpsert, Platform};
use quart_core::errors::ClientError;
use quart_core::testing::{run, yield_all};
use quart_tracking::TimerError;

use crate::common::*;

#[test]
fn a_start_is_queued_saved_and_told() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        let (seen, _guard) = listen(&t);
        assert_eq!(t.start(P1, None).await.unwrap(), e1_running());
        assert_eq!(w.queued(), [(E1.into(), body(None))]);
        assert_eq!(*w.saved.borrow(), [e1_running()]);
        assert_eq!(*seen.borrow(), [e1_running()]);
    });
}

#[test]
fn a_change_is_in_the_queue_then_on_the_disk_before_anyone_hears_of_it() {
    run(async {
        let w = Rc::new(World::new().await);
        let t = w.timer(stopped()).await;
        let seen = Rc::new(RefCell::new(Vec::new()));
        let (note, world) = (seen.clone(), w.clone());
        let _guard = t.on_change(Rc::new(move |state| {
            note.borrow_mut().push((world.queued().len(), world.last_saved() == *state));
        }));
        t.start(P1, None).await.unwrap();
        t.stop(None).await.unwrap();
        assert_eq!(*seen.borrow(), [(1, true), (2, true)]);
    });
}

#[test]
fn a_stop_ends_the_same_entry_and_a_second_one_does_nothing() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, Some("task")).await.unwrap();
        w.at("10:00");
        let stop = quart_core::timer_state::StopRef { task_id: Some("task".into()), ..stop_of(E1, "10:00") };
        assert_eq!(t.stop(None).await.unwrap(), stopped_by(stop.clone()));
        let expected = EntryUpsert { task_id: Some("task".into()), ..body(Some("10:00")) };
        assert_eq!(w.queued()[1], (E1.into(), expected));
        assert_eq!(t.stop(None).await.unwrap(), stopped_by(stop));
        assert_eq!(w.queued().len(), 2);
    });
}

#[test]
fn a_stop_at_an_instant_uses_that_instant() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        t.stop(Some(ms("09:30"))).await.unwrap();
        assert_eq!(w.queued()[1].1.ended_at, Some(on("09:30")));
    });
}

#[test]
fn a_switch_closes_one_entry_and_opens_another_at_the_same_instant() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        w.at("09:20");
        assert_eq!(t.switch_to(P2, None).await.unwrap(), running(E2, P2, "09:20"));
        let next = EntryUpsert { project_id: P2.into(), started_at: on("09:20"), ..body(None) };
        assert_eq!(w.queued()[1..], [(E1.into(), body(Some("09:20"))), (E2.into(), next)]);
    });
}

#[test]
fn a_start_while_running_is_a_switch() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        t.start(P2, None).await.unwrap();
        let changes: Vec<_> = w.queued().into_iter().map(|(id, body)| (id, body.ended_at.is_none())).collect();
        assert_eq!(changes, [(E1.into(), true), (E1.into(), false), (E2.into(), true)]);
    });
}

#[test]
fn a_switch_in_the_instant_of_the_start_gives_the_old_entry_one_second() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        assert_eq!(t.switch_to(P2, None).await.unwrap(), running(E2, P2, "09:00:01"));
        assert_eq!(w.queued()[1], (E1.into(), body(Some("09:00:01"))));
    });
}

#[test]
fn commands_asked_for_together_are_carried_out_in_order_at_their_own_instants() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        let start = t.start(P1, None);
        w.at("09:10");
        let switch = t.switch_to(P2, None);
        w.at("09:25");
        // Nobody waits for the first two.
        drop((start, switch));
        let stop = t.stop(None);
        w.at("11:00");
        let state = stop.await.unwrap();
        assert_eq!((stop_in(&state).entry_id.as_str(), &stop_in(&state).at), (E2, &on("09:25")));
        assert_eq!(w.ends(), [None, Some(on("09:10")), None, Some(on("09:25"))]);
    });
}

#[test]
fn a_change_that_cannot_be_queued_changes_nothing() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        let (seen, _guard) = listen(&t);
        w.outbox.close().await;
        assert!(matches!(t.stop(None).await, Err(TimerError::Outbox(_))));
        assert!(matches!(t.start(P2, None).await, Err(TimerError::Outbox(_))));
        assert_eq!(t.state(), e1_running());
        assert!(seen.borrow().is_empty() && w.saved.borrow().is_empty());
    });
}

#[test]
fn a_listener_that_fails_neither_fails_the_call_nor_silences_the_others() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        let _broken = t.on_change(Rc::new(|_| panic!("a listener that fails, as this test wants")));
        let (seen, _guard) = listen(&t);
        assert_eq!(t.start(P1, None).await.unwrap(), e1_running());
        assert_eq!(seen.borrow().len(), 1);
        // And the timer goes on.
        t.stop(None).await.unwrap();
        assert_eq!(seen.borrow().len(), 2);
    });
}

#[test]
fn a_listener_may_call_the_timer_and_stop_listening() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        let calls = Rc::new(Cell::new(0));
        let own_guard = Rc::new(RefCell::new(None));
        let (timer, count, guard) = (t.clone(), calls.clone(), own_guard.clone());
        own_guard.replace(Some(t.on_change(Rc::new(move |state| {
            count.set(count.get() + 1);
            assert_eq!(timer.state(), *state);
            drop(timer.stop(None));
            drop(guard.take());
        }))));
        t.start(P1, None).await.unwrap();
        yield_all().await;
        assert!(!t.state().is_running());
        assert_eq!((calls.get(), w.queued().len()), (1, 2));
    });
}

#[test]
fn the_heartbeat_is_sent_only_while_running_and_offline_is_fine() {
    run(async {
        let w = World::new().await;
        w.client.heartbeat.answer(|_| Ok(()));
        let t = w.timer(stopped()).await;
        t.heartbeat().await.unwrap();
        assert_eq!(w.client.heartbeat.count(), 0);
        t.start(P1, None).await.unwrap();
        t.heartbeat().await.unwrap();
        assert_eq!(w.client.heartbeat.calls(), [Platform::Windows]);
        w.client.heartbeat.answer(|_| Err(ClientError::network("offline")));
        t.heartbeat().await.unwrap();
        w.client.heartbeat.answer(|_| Err(ClientError::api(401, "unauthorized")));
        assert!(matches!(t.heartbeat().await, Err(TimerError::Client(e)) if e.is(401, "unauthorized")));
    });
}
