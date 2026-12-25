//! A crash between two writes, and a disk that refuses.

use quart_core::api::EntryUpsert;
use quart_core::testing::run;
use quart_tracking::TimerError;

use crate::common::*;

#[test]
fn the_state_survives_a_restart() {
    run(async {
        let w = World::new().await;
        let t = w.timer(stopped()).await;
        t.start(P1, None).await.unwrap();
        assert_eq!(w.restarted().await.state(), t.state());
    });
}

#[test]
fn a_start_queued_but_not_saved_is_running_after_a_load() {
    run(async {
        let w = World::new().await;
        w.queue(E1, body(None)).await;
        let t = w.timer(stopped()).await;
        assert_eq!(t.state(), e1_running());
        assert_eq!(w.last_saved(), t.state());
    });
}

#[test]
fn a_stop_queued_but_not_saved_is_stopped_after_a_load() {
    run(async {
        let w = World::new().await;
        w.queue(E1, body(None)).await;
        w.queue(E1, body(Some("09:30"))).await;
        let t = w.timer(e1_running()).await;
        assert_eq!(t.state(), stopped_by(stop_of(E1, "09:30")));
    });
}

#[test]
fn a_queued_start_wins_over_the_stop_of_a_tail_behind_it() {
    run(async {
        let w = World::new().await;
        // Switched from E1 to E3; E1's stop was refused, its tail E2 stopped again behind E3's start.
        w.queue(E3, EntryUpsert { project_id: P2.into(), ..body(None) }).await;
        w.queue(E2, body(Some("10:50"))).await;
        let e3 = running(E3, P2, "09:00");
        assert_eq!(w.timer(e3.clone()).await.state(), e3);
        // The saved state was right: it isn't written again.
        assert!(w.saved.borrow().is_empty());
        assert_eq!(w.timer(stopped()).await.state(), e3);
    });
}

#[test]
fn the_running_entrys_own_last_change_decides_when_no_start_is_open() {
    run(async {
        let w = World::new().await;
        w.queue(E1, body(None)).await;
        w.queue(E1, body(Some("09:30"))).await;
        w.queue(E2, body(Some("09:45"))).await;
        assert_eq!(w.timer(e1_running()).await.state(), stopped_by(stop_of(E1, "09:30")));
        // Stopped, with a stop the queue knows: kept as saved. Unknown: the queue's last stop.
        let kept = stopped_by(stop_of(E1, "09:29"));
        assert_eq!(w.timer(kept.clone()).await.state(), kept);
        assert_eq!(w.timer(stopped()).await.state(), stopped_by(stop_of(E2, "09:45")));
    });
}

#[test]
fn a_save_that_fails_keeps_the_state_with_the_queue_tells_the_listeners_and_is_an_error() {
    run(async {
        let w = World::new().await;
        let t = w.timer_on(Store { initial: stopped(), saved: w.saved.clone(), full: true }).await;
        let (seen, _guard) = listen(&t);
        let failed = t.start(P1, None).await.unwrap_err();
        assert!(matches!(&failed, TimerError::Store(_)) && failed.to_string().contains("disk full"), "{failed}");
        assert_eq!(w.queued().len(), 1);
        assert_eq!(t.state(), e1_running());
        assert_eq!(*seen.borrow(), [e1_running()]);
    });
}
