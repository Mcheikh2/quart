//! Idle detection (`apps/desktop/test/idle.test.ts`).

use quart_core::time::{MINUTE_MS, Ms, SECOND_MS};
use quart_tracking::IdleDetector;

/// Minutes and seconds after 2026-01-01T00:00:00Z.
fn t(minutes: Ms, seconds: Ms) -> Ms {
    1_767_225_600_000 + minutes * MINUTE_MS + seconds * SECOND_MS
}

fn detector(idle_minutes: f64) -> IdleDetector {
    let mut d = IdleDetector::new(idle_minutes);
    d.reset(t(0, 0));
    d
}

#[test]
fn idle_after_the_set_minutes_without_input() {
    let mut d = detector(5.0);
    assert_eq!(d.check(t(4, 59)), None);
    assert_eq!(d.check(t(5, 0)), Some(t(0, 0)));
}

#[test]
fn an_input_ends_it() {
    let mut d = detector(5.0);
    assert!(d.check(t(6, 0)).is_some());
    d.on_input(t(6, 1));
    assert_eq!(d.check(t(7, 0)), None);
    assert_eq!(d.check(t(11, 1)), Some(t(6, 1)));
}

#[test]
fn idle_since_is_the_last_input() {
    let mut d = detector(2.0);
    d.on_input(t(1, 0));
    d.on_input(t(2, 0));
    assert_eq!(d.last_input_at(), Some(t(2, 0)));
    assert_eq!(d.check(t(10, 0)), Some(t(2, 0)));
}

#[test]
fn an_input_dated_before_the_last_one_does_not_move_it_back() {
    let mut d = detector(5.0);
    d.on_input(t(3, 0));
    d.on_input(t(1, 0));
    assert_eq!(d.last_input_at(), Some(t(3, 0)));
}

#[test]
fn new_minutes_apply_at_once() {
    let mut d = detector(5.0);
    assert_eq!(d.check(t(3, 0)), None);
    d.set_idle_minutes(2.0);
    assert_eq!(d.check(t(3, 0)), Some(t(0, 0)));
}

#[test]
fn there_is_no_last_input_before_the_first_reset() {
    let mut d = IdleDetector::new(5.0);
    assert_eq!(d.last_input_at(), None);
    assert_eq!(d.check(t(100, 0)), None);
    d.reset(t(3, 0));
    assert_eq!(d.last_input_at(), Some(t(3, 0)));
}

#[test]
fn minutes_are_kept_between_1_and_60_and_nan_is_ignored() {
    let mut d = detector(0.0);
    assert_eq!(d.check(t(0, 59)), None);
    assert!(d.check(t(1, 0)).is_some());
    for minutes in [500.0, f64::NAN] {
        d.set_idle_minutes(minutes);
        d.reset(t(0, 0));
        assert_eq!(d.check(t(59, 0)), None);
        assert!(d.check(t(60, 0)).is_some());
    }
    // Never set to a number: 5 minutes.
    let mut d = IdleDetector::new(f64::NAN);
    assert_eq!(d.check(t(0, 0)), None);
    d.reset(t(0, 0));
    assert_eq!((d.check(t(4, 59)), d.check(t(5, 0))), (None, Some(t(0, 0))));
}

#[test]
fn it_says_the_same_until_an_input_or_a_reset() {
    let mut d = detector(5.0);
    assert_eq!(d.check(t(5, 0)), Some(t(0, 0)));
    assert_eq!(d.check(t(30, 0)), Some(t(0, 0)));
    d.set_idle_minutes(60.0);
    assert_eq!(d.check(t(31, 0)), Some(t(0, 0)));
    d.reset(t(40, 0));
    assert_eq!(d.check(t(41, 0)), None);
}
