//! When screenshots are taken.

use quart_core::time::Ms;

/// The part of a block screenshots are taken in, in seconds, and the least time between two.
const WINDOW_START_S: f64 = 30.0;
const WINDOW_END_S: f64 = 570.0;
const MIN_GAP_S: f64 = 60.0;

/// `count` (0 to 3) random instants inside one 10-minute block, in order: within
/// `[block_start + 30 s, block_start + 570 s)`, at least 60 s apart. `rand` gives 0 <= r < 1 (what
/// is out of range is clamped) and is asked once per shot.
///
/// The forced gaps are set aside, the draws share what is left of the window, then each shot is
/// pushed out by the gaps before it. If the gaps ever didn't fit, they would shrink.
pub fn plan_shots(block_start: Ms, count: u8, rand: &dyn Fn() -> f64) -> Vec<Ms> {
    let window = WINDOW_END_S - WINDOW_START_S;
    let gaps = f64::from(count.saturating_sub(1));
    let gap = MIN_GAP_S.min(window / gaps.max(1.0));
    let slack = (window - gaps * gap).max(0.0);
    let mut draws: Vec<f64> =
        (0..count).map(|_| rand()).map(|r| if r.is_finite() { r.clamp(0.0, 0.999_999) } else { 0.0 }).collect();
    draws.sort_by(f64::total_cmp);
    let offset = |(i, r): (u8, f64)| ((WINDOW_START_S + r * slack + f64::from(i) * gap) * 1000.0).floor() as Ms;
    (0..count).zip(draws).map(offset).map(|ms| block_start + ms).collect()
}
