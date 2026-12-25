//! `Tracker: tracking only while the timer runs` (tracker.test.ts).

mod common;

use common::*;
use quart_core::ports::InputKind;

#[test]
fn no_input_sampling_or_capture_while_stopped() {
    scenario(async |h| {
        let tr = h.boot().await;
        h.until("09:12:00").await;
        assert_eq!(h.hook.starts(), 0);
        assert!(h.sample_calls.borrow().is_empty());
        assert!(h.capture_calls.borrow().is_empty());

        tr.start_timer(P1, None).await.unwrap();
        assert!(h.hook.is_active());
        h.work(MIN).await;
        h.time.advance(MIN).await;
        let late_input = h.hook.first_listener();
        tr.stop().await.unwrap();
        h.settle().await;
        assert!(!h.hook.is_active());
        let samples = h.sample_calls.borrow().len();
        assert!(samples > 0);
        let stopped_block = h.last_block("09:10:00").unwrap();
        assert_eq!(stopped_block.tracked_seconds, 120);

        // A callback the OS hook delivers after the stop is ignored.
        h.time.advance(5 * SEC).await;
        let activity = tr.view().today.activity;
        late_input(InputKind::Keyboard, h.time.now() - SEC);
        assert_eq!(tr.view().today.activity, activity);
        h.until("09:40:00").await;
        assert!(!h.hook.is_active());
        assert_eq!(h.hook.starts(), 1);
        assert_eq!(h.sample_calls.borrow().len(), samples);
        // 09:15 and 09:25 and 09:35 were planned shot times, but the timer was stopped.
        assert!(h.capture_calls.borrow().is_empty());
        assert_eq!(h.last_block("09:10:00"), Some(stopped_block));
    });
}

#[test]
fn no_input_sampling_or_capture_while_signed_out() {
    scenario(async |h| {
        let tr = h.start().await;
        assert!(!tr.view().signed_in);
        h.until("09:20:00").await;
        assert!(tr.start_timer(P1, None).await.is_err());
        assert_eq!(h.hook.starts(), 0);
        assert!(h.sample_calls.borrow().is_empty());
        assert!(h.capture_calls.borrow().is_empty());
        assert_eq!(h.time.active(), 0);

        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        tr.sign_out().await.unwrap();
        h.settle().await;
        assert!(!tr.view().signed_in);
        assert!(!h.hook.is_active());
        // The stop went out before the key was forgotten (the fake server refuses calls without it).
        let ends: Vec<_> = h.upserts().into_iter().map(|u| u.ended_at).collect();
        assert_eq!(ends, [None, Some(iso("09:21:00"))]);
        assert_eq!(tr.view().pending, 0);
        assert_eq!(h.tokens.value(), None);
        let samples = h.sample_calls.borrow().len();
        h.until("09:50:00").await;
        assert_eq!(h.sample_calls.borrow().len(), samples);
        assert!(h.capture_calls.borrow().is_empty());
        assert_eq!(h.time.active(), 0);
        assert!(tr.start_timer(P1, None).await.is_err());
        assert_eq!(h.hook.starts(), 1);
    });
}

#[test]
fn no_input_sampling_or_capture_while_the_idle_prompt_is_open() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let late_input = h.hook.first_listener();
        h.work_until("09:01:00").await;
        h.until("09:06:00").await;
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        assert!(!h.hook.is_active());
        let samples = h.sample_calls.borrow().len();
        let captures = h.capture_calls.borrow().len(); // the 09:05 shot came before the prompt
        late_input(InputKind::Keyboard, h.time.now());
        h.until("09:21:00").await; // 09:15 was a planned shot time
        assert_eq!(idle_since(&tr), Some(iso("09:01:00")));
        assert!(!h.hook.is_active());
        assert_eq!(h.hook.starts(), 1);
        assert_eq!(h.sample_calls.borrow().len(), samples);
        assert_eq!(h.capture_calls.borrow().len(), captures);
    });
}
