//! Idle once there has been no input for `idle_minutes`.

use quart_core::time::{MINUTE_MS, Ms};

const DEFAULT_MINUTES: f64 = 5.0;
const MIN_MINUTES: f64 = 1.0;
const MAX_MINUTES: f64 = 60.0;

/// Told of every input and asked now and then; it holds no timers. Once it has said since when the
/// person is idle, it says the same until an input or a reset.
pub struct IdleDetector {
    minutes: f64,
    last: Option<Ms>,
    reported: Option<Ms>,
}

impl IdleDetector {
    pub fn new(idle_minutes: f64) -> Self {
        let mut detector = Self { minutes: DEFAULT_MINUTES, last: None, reported: None };
        detector.set_idle_minutes(idle_minutes);
        detector
    }

    /// Clamped to 1-60; NaN is ignored. Applies on the next `check`.
    pub fn set_idle_minutes(&mut self, minutes: f64) {
        if !minutes.is_nan() {
            self.minutes = minutes.clamp(MIN_MINUTES, MAX_MINUTES);
        }
    }

    pub fn on_input(&mut self, at: Ms) {
        self.reported = None;
        self.last = self.last.max(Some(at));
    }

    /// Start counting from `at` (tracking started or resumed, or the idle prompt was answered).
    pub fn reset(&mut self, at: Ms) {
        self.last = Some(at);
        self.reported = None;
    }

    pub fn last_input_at(&self) -> Option<Ms> {
        self.last
    }

    /// Since when the person has been idle (the last input, or the reset), or `None`.
    pub fn check(&mut self, at: Ms) -> Option<Ms> {
        if self.reported.is_none() {
            self.reported = self.last.filter(|last| (at - last) as f64 >= self.minutes * MINUTE_MS as f64);
        }
        self.reported
    }
}
