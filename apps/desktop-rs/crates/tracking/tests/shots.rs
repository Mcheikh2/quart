//! When screenshots are taken (`apps/desktop/test/capture-schedule.test.ts`).

use std::cell::{Cell, RefCell};

use quart_core::time::Ms;
use quart_tracking::plan_shots;

const START: Ms = 1_767_261_600_000;

/// The original test's generator.
fn seeded(seed: u32) -> impl Fn() -> f64 {
    let seed = Cell::new(u64::from(seed));
    move || {
        seed.set((seed.get() * 1_664_525 + 1_013_904_223) % 4_294_967_296);
        seed.get() as f64 / 4_294_967_296.0
    }
}

/// The plan for a list of draws, in milliseconds after the block's start.
fn scripted(draws: &[f64]) -> Vec<Ms> {
    let left = RefCell::new(draws.iter().copied());
    let rand = || left.borrow_mut().next().expect("one draw per shot");
    let shots = plan_shots(START, u8::try_from(draws.len()).unwrap(), &rand);
    assert_eq!(left.borrow_mut().next(), None);
    shots.into_iter().map(|at| at - START).collect()
}

#[test]
fn shots_keep_to_their_window_and_60_seconds_apart() {
    for seed in 1..=200 {
        for count in 0..=3 {
            let shots = plan_shots(START, count, &seeded(seed));
            assert_eq!(shots.len(), usize::from(count));
            assert!(shots.iter().all(|at| (30_000..570_000).contains(&(at - START))));
            assert!(shots.windows(2).all(|pair| pair[1] - pair[0] >= 60_000));
        }
    }
}

#[test]
fn draws_at_the_edges_stay_in_the_window() {
    for r in [0.0, 0.999_999_999, 1.0] {
        assert_eq!(plan_shots(START, 3, &|| r).len(), 3);
    }
    assert!(plan_shots(START, 3, &|| 1.0)[2] - START < 570_000);
}

#[test]
fn the_same_draws_give_the_same_moments_as_the_typescript_app() {
    assert_eq!(plan_shots(START, 2, &seeded(7)), plan_shots(START, 2, &seeded(7)));
    // The expected moments are what `planShots` answers to these draws.
    assert!(scripted(&[]).is_empty());
    assert_eq!(scripted(&[0.7]), [408_000]);
    assert_eq!(scripted(&[0.123_456, 0.123_456]), [89_258, 149_258]);
    assert_eq!(scripted(&[0.9, 0.1, 0.5]), [72_000, 300_000, 528_000]);
    assert_eq!(scripted(&[1.0, -1.0, f64::NAN]), [30_000, 90_000, 569_999]);
}
