//! Activity counters (`apps/desktop/test/activity.test.ts`).

use quart_core::api::{AppUsageUpload, BLOCK_SECONDS, BlockUpload, MAX_APPS_PER_BLOCK, UsageKind, check_block};
use quart_core::ports::{AppSample, InputKind};
use quart_core::time::{Ms, iso, parse_iso};
use quart_tracking::ActivityAccumulator;

const E1: &str = "11111111-1111-4111-8111-111111111111";
const START: &str = "2026-11-08T09:00:00.000Z";

/// `seconds` after the block starts.
fn at(seconds: f64) -> Ms {
    parse_iso(START).unwrap() + (seconds * 1000.0) as Ms
}

fn new() -> ActivityAccumulator {
    ActivityAccumulator::new(BLOCK_SECONDS)
}

fn tracking() -> ActivityAccumulator {
    let mut a = new();
    a.set_tracking(true, at(0.0));
    a
}

fn app(name: &str) -> AppSample {
    AppSample { app: name.into(), title: None }
}

fn titled(name: &str, title: &str) -> AppSample {
    AppSample { app: name.into(), title: Some(title.into()) }
}

fn usage(name: &str, seconds: i64) -> AppUsageUpload {
    AppUsageUpload { kind: UsageKind::App, name: name.into(), title: None, seconds }
}

/// The first block, counted until `until`.
fn flush(a: &mut ActivityAccumulator, until: f64) -> Option<BlockUpload> {
    a.flush(at(0.0), E1, at(until))
}

fn assert_sendable(b: &BlockUpload) {
    check_block(b).unwrap();
    assert!(b.apps.iter().all(|a| a.seconds <= b.tracked_seconds));
    assert!(b.apps.iter().map(|a| a.seconds).sum::<i64>() <= b.tracked_seconds);
}

#[test]
fn active_keyboard_and_mouse_seconds_are_counted_once_per_second() {
    let mut a = tracking();
    a.on_input(InputKind::Keyboard, at(1.1));
    a.on_input(InputKind::Keyboard, at(1.9));
    a.on_input(InputKind::Mouse, at(1.5));
    a.on_input(InputKind::Mouse, at(3.0));
    let b = flush(&mut a, 10.0).unwrap();
    assert_eq!((b.tracked_seconds, b.keyboard_seconds, b.mouse_seconds, b.active_seconds), (10, 1, 2, 2));
    // A partial flush is a cumulative snapshot: nothing is forgotten.
    assert_eq!(flush(&mut a, 10.0).unwrap().active_seconds, 2);
}

#[test]
fn a_slot_adds_up_across_a_stop_and_a_restart_until_it_is_completely_flushed() {
    let mut a = tracking();
    for s in 0..200 {
        a.on_input(InputKind::Keyboard, at(f64::from(s)));
    }
    a.on_app_sample(&app("Code"), at(200.0), 200.0);
    a.set_tracking(false, at(200.0));
    let b = flush(&mut a, 200.0).unwrap();
    assert_eq!((b.tracked_seconds, b.active_seconds), (200, 200));
    a.set_tracking(true, at(300.0));
    a.on_input(InputKind::Mouse, at(350.0));
    a.on_app_sample(&app("Code"), at(600.0), 300.0);
    let b = flush(&mut a, 600.0).unwrap();
    assert_eq!((b.tracked_seconds, b.active_seconds, b.keyboard_seconds, b.mouse_seconds), (500, 201, 200, 1));
    assert_eq!(b.apps[0], usage("Code", 500));
    check_block(&b).unwrap();
    assert_eq!(flush(&mut a, 600.0), None);
}

#[test]
fn completely_flushed_blocks_are_not_open_any_more() {
    let mut a = tracking();
    for s in 0..1200 {
        a.on_input(InputKind::Mouse, at(f64::from(s)));
    }
    assert_eq!(a.open_block_starts().len(), 2);
    assert_eq!(flush(&mut a, 1200.0).unwrap().active_seconds, 600);
    assert_eq!(a.flush(at(600.0), E1, at(1200.0)).unwrap().active_seconds, 600);
    a.set_tracking(false, at(1200.0));
    assert!(a.open_block_starts().is_empty());
    assert_eq!(flush(&mut a, 1200.0), None);
    assert_eq!(a.flush(at(600.0), E1, at(1200.0)), None);
}

#[test]
fn a_stop_in_the_past_takes_what_came_after_it_away() {
    let mut a = tracking();
    for s in 0..101 {
        a.on_input(InputKind::Keyboard, at(f64::from(s)));
    }
    a.on_app_sample(&app("Code"), at(300.0), 300.0);
    a.set_tracking(false, at(100.0));
    let b = flush(&mut a, 300.0).unwrap();
    assert_eq!((b.tracked_seconds, b.active_seconds, b.apps[0].seconds), (100, 100, 100));
    assert_sendable(&b);
}

#[test]
fn idle_time_recorded_before_a_past_stop_is_cut_with_it() {
    let mut a = tracking();
    a.on_idle_span(at(0.0), at(400.0));
    a.set_tracking(false, at(60.0));
    let b = flush(&mut a, 600.0).unwrap();
    assert_eq!(b.idle_seconds, 60);
    assert_sendable(&b);
}

#[test]
fn a_restart_before_the_previous_stop_counts_no_second_twice() {
    let mut a = tracking();
    a.set_tracking(false, at(500.0));
    a.set_tracking(true, at(100.0));
    a.set_tracking(false, at(600.0));
    let b = flush(&mut a, 600.0).unwrap();
    assert_eq!(b.tracked_seconds, 600);
    assert_sendable(&b);
}

#[test]
fn a_second_belongs_to_the_last_app_seen_in_it() {
    let mut a = tracking();
    a.on_app_sample(&app("A"), at(100.0), 100.0);
    a.on_app_sample(&app("B"), at(100.0), 100.0);
    let b = flush(&mut a, 100.0).unwrap();
    assert_sendable(&b);
    assert_eq!(b.apps, [usage("B", 100)]);
}

#[test]
fn absurd_input_costs_and_counts_no_more_than_a_block() {
    let mut a = tracking();
    a.on_app_sample(&app("Code"), at(600.0), f64::INFINITY);
    a.on_app_sample(&app("X"), at(600.0), f64::NAN);
    a.on_app_sample(&app("X"), at(600.0), -5.0);
    a.on_app_sample(&app("X"), at(600.0), 0.9);
    a.on_app_sample(&app("  "), at(600.0), 5.0);
    a.on_idle_span(0, at(600.0));
    let b = flush(&mut a, 600.0).unwrap();
    assert_eq!(b.apps, [usage("Code", 600)]);
    assert_eq!(b.idle_seconds, 600);
    check_block(&b).unwrap();
}

#[test]
fn nothing_is_recorded_while_tracking_is_off() {
    let mut a = new();
    a.on_input(InputKind::Keyboard, at(1.0));
    a.on_idle_span(at(2.0), at(5.0));
    a.on_app_sample(&app("Code"), at(6.0), 5.0);
    assert!(a.open_block_starts().is_empty());
    assert_eq!(flush(&mut a, 600.0), None);
    a.set_tracking(true, at(10.0));
    a.set_tracking(false, at(20.0));
    a.on_input(InputKind::Mouse, at(25.0));
    let b = flush(&mut a, 600.0).unwrap();
    assert_eq!((b.tracked_seconds, b.mouse_seconds, b.idle_seconds), (10, 0, 0));
    assert!(b.apps.is_empty());
}

#[test]
fn tracked_seconds_end_at_the_stop_inside_a_block() {
    let mut a = new();
    a.set_tracking(true, at(100.0));
    a.set_tracking(false, at(250.0));
    a.set_tracking(true, at(300.0));
    a.set_tracking(false, at(310.0));
    assert_eq!(flush(&mut a, 600.0).unwrap().tracked_seconds, 160);
}

#[test]
fn an_idle_span_counts_as_idle_seconds() {
    let mut a = tracking();
    a.on_idle_span(at(10.0), at(40.0));
    let b = flush(&mut a, 100.0).unwrap();
    assert_eq!((b.idle_seconds, b.tracked_seconds), (30, 100));
}

#[test]
fn what_crosses_a_block_boundary_is_split_there() {
    let mut a = new();
    a.set_tracking(true, at(590.0));
    a.on_app_sample(&app("Code"), at(610.0), 20.0);
    let starts: Vec<_> = a.open_block_starts().into_iter().map(iso).collect();
    assert_eq!(starts, ["2026-11-08T09:00:00.000Z", "2026-11-08T09:10:00.000Z"]);
    // Counted until long after its end: a block stops at its end.
    let b = flush(&mut a, 5000.0).unwrap();
    assert_eq!((b.tracked_seconds, b.apps), (10, vec![usage("Code", 10)]));
    let b = a.flush(at(600.0), E1, at(630.0)).unwrap();
    assert_eq!((b.tracked_seconds, b.apps[0].seconds), (30, 10));
}

#[test]
fn apps_are_summed_and_only_the_100_most_used_are_kept() {
    let mut a = tracking();
    for i in 0..120 {
        a.on_app_sample(&app(&format!("app{i}")), at(f64::from(i + 1)), 1.0);
    }
    a.on_app_sample(&titled("big", "Doc"), at(130.0), 10.0);
    a.on_app_sample(&titled("big", "Doc2"), at(135.0), 5.0);
    let b = flush(&mut a, 140.0).unwrap();
    assert_eq!(b.apps.len(), MAX_APPS_PER_BLOCK);
    assert_eq!(b.apps[0], AppUsageUpload { title: Some("Doc2".into()), ..usage("big", 15) });
}

#[test]
fn a_flushed_block_passes_the_checks_made_before_sending() {
    let mut a = tracking();
    a.on_input(InputKind::Keyboard, at(1.0));
    a.on_idle_span(at(5.0), at(9.0));
    a.on_app_sample(&app("Code"), at(20.0), 20.0);
    let b = flush(&mut a, 600.0).unwrap();
    check_block(&b).unwrap();
    assert_eq!((b.entry_id.as_str(), b.block_start.as_str()), (E1, START));
}

#[test]
fn long_names_and_titles_are_cut_to_what_the_server_takes() {
    let mut a = tracking();
    // Two units per emoji: the last one would not fit whole.
    a.on_app_sample(&titled(&format!(" x{}", "😀".repeat(1024)), &format!("x{}", "😀".repeat(512))), at(5.0), 5.0);
    let b = flush(&mut a, 10.0).unwrap();
    assert_eq!(b.apps[0].name, format!("x{}", "😀".repeat(1023)));
    assert_eq!(b.apps[0].title, Some(format!("x{}", "😀".repeat(511))));
    check_block(&b).unwrap();
}

#[test]
fn a_repeated_start_or_stop_changes_nothing() {
    let mut a = new();
    a.set_tracking(false, at(0.0));
    a.set_tracking(true, at(0.0));
    a.set_tracking(true, at(30.0));
    a.set_tracking(false, at(50.0));
    a.set_tracking(false, at(55.0));
    a.set_tracking(true, at(60.0));
    a.set_tracking(false, at(100.0));
    let b = flush(&mut a, 600.0).unwrap();
    assert_eq!(b.tracked_seconds, 90);
    check_block(&b).unwrap();
}
