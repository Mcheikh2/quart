//! An entry the server closed while nobody was here. `E1` runs here from 09:00; the person left at
//! 09:31 (the idle prompt is still open); the office PC started at 10:00, which closed `E1` there.

use quart_core::api::EntryDto;
use quart_core::testing::run;
use quart_core::timer_state::{OtherDevice, Stopped, TimerState};

use crate::common::*;

fn taken_over() -> EntryDto {
    ended(E1, "10:00")
}

fn office() -> EntryDto {
    by_extension(started(E2, "10:00"))
}

fn stopped_at_the_last_sign(other_device: Option<OtherDevice>) -> TimerState {
    TimerState::Stopped(Stopped { other_device, pending_stop: Some(stop_of(E1, "09:31")), stop_rejected: false })
}

#[test]
fn a_takeover_seen_by_a_reconcile_is_shortened_to_the_last_sign_of_life() {
    run(async {
        let w = World::new().await;
        w.last_seen.set(Some(ms("09:31")));
        let t = w.timer(e1_running()).await;
        w.server_runs(Some(office()));
        w.server_stores(taken_over());
        assert_eq!(t.reconcile().await.unwrap(), stopped_at_the_last_sign(Some(OtherDevice::StoppedHere)));
        assert_eq!(w.queued(), [(E1.into(), body(Some("09:31")))]);
    });
}

#[test]
fn an_entry_closed_with_the_company_is_shortened_too() {
    run(async {
        let w = World::new().await;
        w.last_seen.set(Some(ms("09:31")));
        let t = w.timer(e1_running()).await;
        w.server_runs(None);
        w.server_stores(taken_over());
        assert_eq!(t.reconcile().await.unwrap(), stopped_at_the_last_sign(None));
        assert_eq!(w.ends(), [Some(on("09:31"))]);
    });
}

#[test]
fn the_engines_pair_of_events_sends_the_same_stop() {
    run(async {
        let w = World::new().await;
        w.last_seen.set(Some(ms("09:31")));
        let t = w.timer(e1_running()).await;
        t.on_sync_event(&reconciled(taken_over())).await.unwrap();
        t.on_sync_event(&adopted(Some(office()), Some(taken_over()))).await.unwrap();
        assert_eq!(t.state(), stopped_at_the_last_sign(Some(OtherDevice::StoppedHere)));
        assert_eq!(w.ends(), [Some(on("09:31"))]);
    });
}

#[test]
fn nothing_is_sent_when_the_person_was_here_or_the_server_closed_it_earlier() {
    run(async {
        let w = World::new().await;
        // No prompt: the person was here, and the takeover is the truth.
        let t = w.timer(e1_running()).await;
        w.server_runs(Some(office()));
        assert_eq!(t.reconcile().await.unwrap(), stopped_with(OtherDevice::StoppedHere));
        assert_eq!(w.client.get_entry.count(), 0);
        // The other device started before the person left this one: a stop at 09:31 would extend it.
        w.last_seen.set(Some(ms("09:31")));
        for end in ["09:20", "09:31"] {
            let u = w.timer(e1_running()).await;
            u.on_sync_event(&adopted(Some(office()), Some(ended(E1, end)))).await.unwrap();
            assert_eq!(u.state(), stopped_with(OtherDevice::StoppedHere));
        }
        assert!(w.queued().is_empty());
    });
}

#[test]
fn the_stop_is_never_before_the_start_and_one_second() {
    run(async {
        let w = World::new().await;
        w.last_seen.set(Some(ms("08:59")));
        let t = w.timer(e1_running()).await;
        t.on_sync_event(&adopted(Some(office()), Some(taken_over()))).await.unwrap();
        assert_eq!(w.ends(), [Some(on("09:00:01"))]);
    });
}
