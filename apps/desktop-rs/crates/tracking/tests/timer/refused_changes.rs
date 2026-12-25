//! The engine's real pair of events, a refused change then what the server runs, and the same found
//! out by a reconcile. A deletion cut the slot [09:10, 09:20) out of `E1`: it ends at 09:10, and its
//! tail `E3` runs from 09:20.

use std::rc::Rc;

use quart_core::api::EntryDto;
use quart_core::errors::ClientError;
use quart_core::testing::run;
use quart_core::timer_state::{OtherDevice, Stopped, TimerState};
use quart_tracking::TimerService;

use crate::common::*;

fn closed() -> EntryDto {
    ended(E1, "09:10")
}

fn tail() -> EntryDto {
    started(E3, "09:20")
}

async fn pair(t: &Rc<TimerService>, runs: EntryDto) {
    t.on_sync_event(&reconciled(closed())).await.unwrap();
    t.on_sync_event(&adopted(Some(runs), Some(closed()))).await.unwrap();
}

#[test]
fn stopped_then_restarted_the_tail_is_stopped_at_the_saved_instant() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        t.stop(Some(ms("09:30"))).await.unwrap();
        let t = w.restarted().await;
        w.at("12:00");
        pair(&t, tail()).await;
        w.assert_last_stop(E3, "09:30");
        assert_eq!(stop_in(&t.state()).entry_id, E3);
    });
}

#[test]
fn a_reconcile_at_launch_leaves_the_queued_stop_alone() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        t.stop(Some(ms("09:30"))).await.unwrap();
        let t = w.restarted().await;
        w.server_runs(Some(dto(E1)));
        let before = w.queued().len();
        assert_eq!(stop_in(&t.reconcile().await.unwrap()).entry_id, E1);
        assert_eq!(w.queued().len(), before);
        // The start is sent, the stop is refused: the pair arrives.
        for _ in 0..2 {
            w.outbox.ack(&w.outbox.head().unwrap().id, &[]).await.unwrap();
        }
        w.at("12:00");
        pair(&t, tail()).await;
        w.assert_last_stop(E3, "09:30");
        assert_eq!(other_device(&t.state()), None);
    });
}

#[test]
fn a_reconcile_at_launch_stops_the_own_tail_at_the_saved_instant() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped_by(stop_of(E1, "09:30"))).await;
        w.server_runs(Some(tail()));
        w.server_stores(closed());
        let s = t.reconcile().await.unwrap();
        w.assert_last_stop(E3, "09:30");
        assert_eq!((stop_in(&s).entry_id.as_str(), other_device(&s)), (E3, None));
    });
}

#[test]
fn a_reconcile_at_launch_tells_of_another_machine_and_keeps_the_stop() {
    run(async {
        let w = World::new().await;
        let stop = stop_of(E1, "09:30");
        let t = w.timer(stopped_by(stop.clone())).await;
        w.server_runs(Some(started(E3, "09:41")));
        let expected = Stopped { other_device: Some(OtherDevice::Elsewhere), pending_stop: Some(stop), ..Stopped::default() };
        assert_eq!(t.reconcile().await.unwrap(), TimerState::Stopped(expected));
        assert!(w.queued().is_empty());
    });
}

#[test]
fn while_running_the_split_tail_is_adopted_and_nothing_is_stopped() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        pair(&t, tail()).await;
        assert_eq!(t.state(), running(E3, P1, "09:20"));
        assert!(w.queued().is_empty());
    });
}

#[test]
fn while_running_another_machines_entry_stops_this_timer_only() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        pair(&t, by_extension(started(E3, "09:41"))).await;
        assert_eq!(t.state(), stopped_with(OtherDevice::StoppedHere));
        assert!(w.queued().is_empty());
    });
}

#[test]
fn a_reconcile_adopts_the_own_split_tail() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        w.server_runs(Some(tail()));
        w.server_stores(closed());
        assert_eq!(entry_of(&t.reconcile().await.unwrap()), E3);
    });
}

#[test]
fn a_timer_started_on_the_grid_elsewhere_is_never_taken_for_the_tail() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        // The office PC started at exactly 09:20, closing E1 there.
        w.server_runs(Some(tail()));
        w.server_stores(ended(E1, "09:20"));
        assert_eq!(t.reconcile().await.unwrap(), stopped_with(OtherDevice::StoppedHere));
        assert_eq!(w.client.get_entry.calls(), [E1]);
        // E1 as stored can't be read: nothing is decided yet.
        let u = w.timer(e1_running()).await;
        w.client.get_entry.answer(|_| Err(ClientError::network("offline")));
        assert_eq!(u.reconcile().await.unwrap(), e1_running());
    });
}

#[test]
fn after_a_switch_the_old_tail_is_stopped_at_the_switch() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        w.at("09:30");
        t.switch_to(P2, None).await.unwrap();
        pair(&t, tail()).await;
        w.assert_last_stop(E3, "09:30");
        assert_eq!(entry_of(&t.state()), E2);
    });
}
