//! What the sync engine found out about an entry: this device's own tail is adopted (or stopped
//! again), another machine's timer never is.

use quart_core::api::EntryDto;
use quart_core::events::SyncEvent;
use quart_core::testing::run;
use quart_core::timer_state::{OtherDevice, Stopped, TimerState};

use crate::common::*;

/// `E1` as a screenshot deletion of the slot that starts at `end` leaves it.
fn cut_at(end: &str) -> Option<EntryDto> {
    Some(ended(E1, end))
}

#[test]
fn the_split_tail_replaces_the_running_entry() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        t.on_sync_event(&adopted(Some(started(E2, "09:20")), cut_at("09:10"))).await.unwrap();
        assert_eq!(t.state(), running(E2, P1, "09:20"));
        assert_eq!(w.last_saved(), t.state());
    });
}

#[test]
fn the_tail_after_several_cut_slots_is_adopted_too() {
    run(async {
        let w = World::new().await;
        for start in ["09:30", "09:40"] {
            let t = w.timer(e1_running()).await;
            t.on_sync_event(&adopted(Some(started(E2, start)), cut_at("09:10"))).await.unwrap();
            assert_eq!(t.state(), running(E2, P1, start));
        }
    });
}

#[test]
fn a_trimmed_entry_is_adopted_whatever_the_case_of_its_id() {
    run(async {
        // The original's ids are all digits, which have no case.
        let (upper, lower) = ("ABCDEF01-0000-4000-8000-ABCDEF012345", "abcdef01-0000-4000-8000-abcdef012345");
        let w = World::new().await;
        let t = w.timer(running(lower, P1, "09:00")).await;
        let entry = Some(started(lower, "09:07"));
        t.on_sync_event(&SyncEvent::RunningAdopted { stale_entry_id: upper.into(), entry, stale_entry: None }).await.unwrap();
        assert_eq!(t.state(), running(lower, P1, "09:07"));
    });
}

#[test]
fn another_machines_entry_is_never_adopted() {
    run(async {
        let w = World::new().await;
        let on_the_grid = started(E2, "09:20");
        for (other, stale) in [
            (started(E2, "09:17"), cut_at("09:10")), // off the grid
            (EntryDto { project_id: P2.into(), ..on_the_grid.clone() }, cut_at("09:10")),
            (EntryDto { task_id: Some("x".into()), ..on_the_grid.clone() }, cut_at("09:10")),
            // Started on the grid elsewhere, which closed E1 right there (no deleted slot in between).
            (on_the_grid.clone(), cut_at("09:20")),
            (on_the_grid.clone(), None), // E1 as stored is not known
        ] {
            let t = w.timer(e1_running()).await;
            t.on_sync_event(&adopted(Some(other), stale)).await.unwrap();
            assert_eq!(t.state(), stopped_with(OtherDevice::StoppedHere));
        }
    });
}

#[test]
fn another_kind_of_timer_or_none_stops_this_one() {
    run(async {
        let w = World::new().await;
        for entry in [Some(by_extension(dto(E2))), None] {
            let t = w.timer(e1_running()).await;
            t.on_sync_event(&adopted(entry, None)).await.unwrap();
            assert_eq!(t.state(), stopped_with(OtherDevice::StoppedHere));
            assert_eq!(w.last_saved(), t.state());
        }
    });
}

#[test]
fn the_tail_of_an_entry_the_person_stopped_is_stopped_again() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        w.at("09:30");
        t.stop(None).await.unwrap();
        t.on_sync_event(&adopted(Some(started(E2, "09:20")), cut_at("09:10"))).await.unwrap();
        assert_eq!(w.last_queued().1.started_at, on("09:20"));
        w.assert_last_stop(E2, "09:30");
        assert!(!t.state().is_running());
    });
}

#[test]
fn after_a_restart_the_stop_goes_out_again_at_its_saved_instant() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        t.stop(Some(ms("09:30"))).await.unwrap();
        let t = w.restarted().await;
        w.at("12:00");
        t.on_sync_event(&adopted(Some(started(E2, "09:20")), cut_at("09:10"))).await.unwrap();
        w.assert_last_stop(E2, "09:30");
    });
}

#[test]
fn a_stop_sent_again_leaves_the_tail_one_second() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped_by(stop_of(E1, "09:05"))).await;
        t.on_sync_event(&adopted(Some(started(E1, "09:10")), None)).await.unwrap();
        w.assert_last_stop(E1, "09:10:01");
    });
}

#[test]
fn the_stop_is_kept_until_something_new_starts() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        t.stop(Some(ms("09:30"))).await.unwrap();
        t.on_sync_event(&reconciled(ended(E1, "09:30"))).await.unwrap();
        assert_eq!(stop_in(&t.state()).entry_id, E1);
        t.start(P2, None).await.unwrap();
        assert!(t.state().is_running());
    });
}

#[test]
fn nothing_is_stopped_again_without_a_stop_of_that_entry() {
    run(async {
        let w = World::new().await;
        for state in [stopped(), stopped_with(OtherDevice::StoppedHere)] {
            let t = w.timer(state.clone()).await;
            t.on_sync_event(&adopted(Some(dto(E2)), None)).await.unwrap();
            assert!(w.queued().is_empty());
            assert_eq!(t.state(), state);
        }
    });
}

#[test]
fn another_machines_entry_is_never_stopped() {
    run(async {
        let w = World::new().await;
        // Stopped here and asleep; another machine started E3 meanwhile.
        for other in [
            started(E3, "11:03"), // off the grid
            // On the grid, a whole number of slots after E1's end, but E1 ended at this device's own
            // stop (taken by the server, even exactly on a boundary): it was closed, not cut.
            started(E3, "11:10"),
            EntryDto { project_id: P2.into(), ..started(E3, "09:10") },
        ] {
            let t = w.timer(stopped_by(stop_of(E1, "10:00"))).await;
            t.on_sync_event(&adopted(Some(other), cut_at("10:00"))).await.unwrap();
            assert!(w.queued().is_empty());
            // The person had stopped this timer: the other device didn't stop it.
            assert_eq!(t.state(), stopped_with(OtherDevice::Elsewhere));
        }
    });
}

#[test]
fn an_entry_closed_elsewhere_stops_the_timer_only_if_it_is_the_running_one() {
    run(async {
        let w = World::new().await;
        let t = w.timer(e1_running()).await;
        t.on_sync_event(&reconciled(ended(E2, "09:00"))).await.unwrap();
        assert!(t.state().is_running());
        t.on_sync_event(&reconciled(dto(E1))).await.unwrap();
        assert!(t.state().is_running());
        t.on_sync_event(&reconciled(ended(E1, "09:05"))).await.unwrap();
        assert_eq!(t.state(), stopped());
    });
}

#[test]
fn the_stop_of_a_slot_deleted_while_it_was_queued_closes_the_tail() {
    run(async {
        // The stop at 10:35 is still queued; [10:30, 10:40) is deleted: E1 is cut, its tail starts at 10:40.
        // Then the same with several slots cut on the web, up to 11:00.
        for (start, floor) in [("10:40", "10:40:01"), ("11:00", "11:00:01")] {
            let w = World::new().await;
            let t = w.timer(stopped_by(stop_of(E1, "10:35"))).await;
            t.on_sync_event(&adopted(Some(started(E2, start)), cut_at("10:30"))).await.unwrap();
            w.assert_last_stop(E2, floor);
            assert_eq!((stop_in(&t.state()).entry_id.as_str(), other_device(&t.state())), (E2, None));
        }
    });
}

#[test]
fn a_stop_exactly_on_a_boundary_still_matches_its_tail() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped_by(stop_of(E1, "10:30"))).await;
        // [10:20, 10:30) was deleted while the stop at 10:30 was still queued.
        t.on_sync_event(&adopted(Some(started(E2, "10:30")), cut_at("10:20"))).await.unwrap();
        w.assert_last_stop(E2, "10:30:01");
    });
}

#[test]
fn a_stop_refused_again_and_again_is_sent_again_once_then_told() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped_by(stop_of(E1, "09:30"))).await;
        let rejected = |state: &TimerState| matches!(state, TimerState::Stopped(Stopped { stop_rejected: true, .. }));
        // The entry as stored still runs.
        let same = adopted(Some(dto(E1)), None);
        t.on_sync_event(&same).await.unwrap();
        assert_eq!(w.queued().len(), 1);
        assert!(!rejected(&t.state()));
        let (seen, _guard) = listen(&t);
        t.on_sync_event(&same).await.unwrap();
        t.on_sync_event(&same).await.unwrap();
        assert_eq!((w.queued().len(), seen.borrow().len()), (1, 1));
        assert!(rejected(&t.state()));
        assert_eq!(stop_in(&t.state()).entry_id, E1);
        // Also after a restart.
        let t = w.restarted().await;
        t.on_sync_event(&same).await.unwrap();
        assert_eq!(w.queued().len(), 1);
        assert!(rejected(&t.state()));
        // A new start clears it.
        t.start(P1, None).await.unwrap();
        assert!(t.state().is_running());
    });
}
