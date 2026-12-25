//! What the TypeScript app gets wrong and this one must not: requests as fast as the network goes
//! when only some of them get through, time counted while a stop is being written, an answer that
//! undoes that stop, and a sign-out lost because the app ended first.

use std::io;
use std::time::Duration;

use quart_core::api::BlocksUploadResponse;
use quart_core::bridge::IdleResolution;
use quart_core::errors::ClientError;
use quart_core::ports::PowerEvent;
use quart_core::testing::{FsAnswer, Gate, run, yield_all};
use quart_core::time::{MINUTE_MS, Ms, SECOND_MS, iso, parse_iso};
use tokio::task::yield_now;

use super::any_order::answer_like_a_server;
use super::{PROJECT, START, World, stored};

fn at(ms: Ms) -> String {
    iso(parse_iso(START).unwrap() + ms)
}

/// Signed in to a server that answers everything, for a company that takes screenshots.
async fn on_a_whole_server() -> World {
    let w = World::new().await;
    answer_like_a_server(&w);
    w.tracker.sign_in().await.unwrap();
    w
}

/// The person works for `ms`: an input every ten seconds.
async fn work(w: &World, ms: Ms) {
    for _ in 0..ms / (10 * SECOND_MS) {
        w.press_a_key();
        w.time.advance(10 * SECOND_MS).await;
    }
}

/// [`work`] for a minute, in which the app asks the server for a handful of things at most: a loop
/// fails here instead of going on for ever.
async fn work_a_minute(w: &World) {
    let asked = || w.api.running.count() + w.api.put_object.count() + w.api.upload_blocks.count();
    let before = asked();
    for _ in 0..6 {
        work(w, 10 * SECOND_MS).await;
        assert!(asked() - before <= 20, "{} requests within a minute", asked() - before);
    }
}

/// From now on the disk answers nothing until the gate opens, and is slow after that.
fn hold_the_disk(w: &World) -> Gate {
    let gate = Gate::default();
    let disk = gate.clone();
    w.fs.intercept(move |_| {
        let disk = disk.clone();
        FsAnswer::Wait(Box::pin(async move {
            disk.passed().await;
            yield_now().await;
        }))
    });
    gate
}

fn senses(w: &World) -> bool {
    w.tracker.counting.is_on() || w.computer.hook.borrow().is_some()
}

fn seconds_sent(w: &World) -> i64 {
    w.api.upload_blocks.calls().into_iter().flatten().map(|block| block.tracked_seconds).sum()
}

/* ---------- a network that lets only some requests through ---------- */

/// A firewall that knows Quart but not the address its pictures are stored at.
#[test]
fn a_picture_storage_that_cannot_be_reached_does_not_make_the_app_offline_nor_ask_without_end() {
    run(async {
        let w = on_a_whole_server().await;
        w.api.put_object.answer(|_| Err(ClientError::network("blocked")));
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        for _ in 0..40 {
            work_a_minute(&w).await;
            assert!(w.tracker.view().online);
        }
        // Tried less and less often, at last every five minutes.
        assert!((8..=20).contains(&w.api.put_object.count()), "{} tries", w.api.put_object.count());
        assert!(w.api.running.count() <= 42, "{} checks of the timer", w.api.running.count());
    });
}

/// A proxy that answers small requests and drops the large ones: each answer looks like the network
/// coming back.
#[test]
fn a_network_that_comes_back_all_the_time_is_tried_again_once_a_minute() {
    run(async {
        let w = on_a_whole_server().await;
        let gets_through = |blocks: Vec<_>| Ok(BlocksUploadResponse { accepted: blocks.len() as i64, rejected: vec![] });
        w.api.upload_blocks.answer(|_| Err(ClientError::network("reset")));
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        for _ in 0..40 {
            work_a_minute(&w).await;
        }
        assert!((20..=45).contains(&w.api.upload_blocks.count()), "{} tries", w.api.upload_blocks.count());
        assert!(w.api.running.count() <= 82, "{} checks of the timer", w.api.running.count());

        // Nothing is lost, and nothing waits for long once everything gets through.
        w.api.upload_blocks.answer(gets_through);
        w.tracker.stop().await.unwrap();
        w.time.advance(2 * MINUTE_MS).await;
        assert_eq!(w.tracker.view().pending, 0);
    });
}

#[test]
fn a_network_back_twice_in_a_minute_is_tried_at_once_then_within_that_minute() {
    run(async {
        let w = on_a_whole_server().await;
        let offline = || ClientError::network("offline");
        let lost = || {
            w.api.upsert_entry.answer(move |_| Err(offline()));
            w.api.own_summary.answer(move |()| Err(offline()));
            w.api.running.answer(move |()| Err(offline()));
        };
        let back = || answer_like_a_server(&w);
        lost();
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        w.tracker.stop().await.unwrap();
        yield_all().await;
        assert!(w.tracker.view().pending > 0 && !w.tracker.view().online);

        // The first answer to anything brings everything out at once.
        back();
        w.tracker.clone().refresh_me().await;
        yield_all().await;
        assert_eq!(w.tracker.view().pending, 0);

        lost();
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        w.tracker.stop().await.unwrap();
        yield_all().await;
        back();
        w.tracker.clone().refresh_me().await;
        yield_all().await;
        assert!(w.tracker.view().pending > 0 && w.tracker.view().online);
        w.time.advance(MINUTE_MS + 5 * SECOND_MS).await;
        assert_eq!(w.tracker.view().pending, 0);
    });
}

/* ---------- a stop being written ---------- */

#[test]
fn nothing_is_recorded_between_the_stop_and_the_moment_it_is_on_the_disk() {
    run(async {
        let w = World::signed_in().await;
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        work(&w, MINUTE_MS).await;
        let disk = hold_the_disk(&w);
        let stopping = w.tracker.stop();
        yield_all().await;
        // A short sleep: the timer still says "running" when the computer wakes up.
        w.power.send(PowerEvent::Suspend);
        w.time.set(w.time.now() + 10 * SECOND_MS);
        w.power.send(PowerEvent::Resume);
        yield_all().await;
        assert!(!senses(&w));
        w.time.set(w.time.now() + 20 * SECOND_MS);
        disk.open();
        stopping.await.unwrap();
        w.tracker.settled().await;
        assert!(!senses(&w));
        assert_eq!(w.entries_sent().last().unwrap().1, Some(at(MINUTE_MS)));
        assert_eq!(seconds_sent(&w), 60);
    });
}

#[test]
fn a_start_stopped_before_it_is_on_the_disk_records_nothing() {
    run(async {
        let w = World::signed_in().await;
        let disk = hold_the_disk(&w);
        drop(w.tracker.start_timer(PROJECT, None));
        yield_all().await;
        let stopping = w.tracker.stop();
        disk.open();
        for _ in 0..200 {
            yield_now().await;
            assert!(!senses(&w));
        }
        stopping.await.unwrap();
        w.tracker.settled().await;
        assert!(!w.tracker.view().timer.is_running());
        assert_eq!(seconds_sent(&w), 0);
    });
}

#[test]
fn a_stop_that_cannot_be_written_lets_the_time_go_on() {
    run(async {
        let w = World::signed_in().await;
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        w.fs.intercept(|_| FsAnswer::Fail(io::Error::other("disk full")));
        assert!(w.tracker.stop().await.is_err());
        w.fs.stop_intercepting();
        assert!(w.tracker.view().timer.is_running() && senses(&w));
    });
}

/// The window has no button left once one was pressed; the tray's Stop is always there.
#[test]
fn an_answer_that_keeps_the_time_does_not_undo_a_stop_being_written() {
    run(async {
        let ways: [fn(&World); 3] = [
            |w| drop(w.tracker.stop()),
            |w| drop(w.tracker.resolve_idle(IdleResolution::DiscardStop)),
            |w| drop(w.tracker.sign_out()),
        ];
        for end_it in ways {
            let w = World::signed_in().await;
            w.tracker.start_timer(PROJECT, None).await.unwrap();
            work(&w, MINUTE_MS).await;
            w.time.advance(6 * MINUTE_MS).await;
            assert!(w.tracker.view().idle_prompt.is_some());

            let disk = hold_the_disk(&w);
            end_it(&w);
            yield_all().await;
            drop(w.tracker.resolve_idle(IdleResolution::Keep));
            yield_all().await;
            assert!(!senses(&w));
            disk.open();
            yield_all().await;
            w.tracker.settled().await;
            assert!(!senses(&w) && w.tracker.view().idle_prompt.is_none());
            // Stopped at the last input, and not a second counted after it.
            assert_eq!(w.entries_sent().last().unwrap().1, Some(at(50 * SECOND_MS)));
            assert_eq!(seconds_sent(&w), 50);
        }
    });
}

#[test]
fn the_question_can_be_answered_again_when_the_stop_could_not_be_written() {
    run(async {
        let w = World::signed_in().await;
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        w.time.advance(6 * MINUTE_MS).await;
        w.fs.intercept(|_| FsAnswer::Fail(io::Error::other("disk full")));
        assert!(w.tracker.stop().await.is_err());
        assert!(w.tracker.resolve_idle(IdleResolution::DiscardStop).await.is_err());
        w.fs.stop_intercepting();
        assert!(w.tracker.view().idle_prompt.is_some());
        w.tracker.resolve_idle(IdleResolution::Keep).await.unwrap();
        assert!(w.tracker.view().idle_prompt.is_none() && senses(&w));
    });
}

/* ---------- the app ends first ---------- */

#[test]
fn a_sign_out_holds_when_the_app_ends_before_it() {
    run(async {
        let w = World::signed_in().await;
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        w.tracker.settled().await;
        w.time.advance(5 * SECOND_MS).await;
        // The server is silent: the sign-out waits five seconds for it, the end of the app less.
        w.api.upsert_entry.answer_async(Gate::default().then(|sent| Ok(stored(sent))));
        drop(w.tracker.sign_out());
        yield_all().await;
        let ending = quart_core::task::start(w.tracker.shutdown(Duration::from_secs(2)));
        yield_all().await;
        assert!(w.computer.key.borrow().is_some(), "what is queued is still being sent");
        w.time.advance(2 * SECOND_MS).await;
        ending.await;
        assert_eq!(w.computer.key.borrow().as_deref(), None);
        assert!(w.tracker.view().pending > 0, "the queue is kept");
    });
}

/// Ending the app is not a sign-out.
#[test]
fn the_app_that_just_ends_stays_signed_in() {
    run(async {
        let w = World::signed_in().await;
        w.tracker.shutdown(Duration::ZERO).await;
        assert_eq!(w.computer.key.borrow().as_deref(), Some("key-1"));
    });
}
