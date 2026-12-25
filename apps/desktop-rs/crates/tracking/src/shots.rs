//! When screenshots are taken.

use quart_core::time::Ms;

/// `count` (0 to 3) random instants inside one 10-minute block, in order. `rand` gives 0 <= r < 1.
#[expect(unused_variables, reason = "not written yet")]
pub fn plan_shots(block_start: Ms, count: u8, rand: &dyn Fn() -> f64) -> Vec<Ms> {
    todo!()
}
