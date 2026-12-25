//! Idle once there has been no input for `idle_minutes`.

use quart_core::time::Ms;

pub struct IdleDetector {
    minutes: f64,
}

#[expect(unused_variables, reason = "not written yet")]
impl IdleDetector {
    pub fn new(idle_minutes: f64) -> Self {
        Self { minutes: idle_minutes }
    }

    /// Clamped to 1-60; NaN is ignored. Applies on the next `check`.
    pub fn set_idle_minutes(&mut self, minutes: f64) {
        let _ = self.minutes;
        todo!()
    }

    pub fn on_input(&mut self, at: Ms) {
        todo!()
    }

    /// Start counting from `at` (tracking started or resumed, or the idle prompt was answered).
    pub fn reset(&mut self, at: Ms) {
        todo!()
    }

    pub fn last_input_at(&self) -> Option<Ms> {
        todo!()
    }

    /// Since when the person has been idle, or `None`.
    pub fn check(&mut self, at: Ms) -> Option<Ms> {
        todo!()
    }
}
