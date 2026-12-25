//! Whether the keyboard or the mouse is being used, while the timer runs.
//!
//! Windows tells a hidden window of each key press and mouse move (Raw Input). Only the kind of
//! device is asked for: which key, which button and where the pointer is are never read.

use quart_core::ports::{InputHook, OnInput, PortError};

/// Create and use it on the engine's thread (it needs its `LocalSet`).
#[derive(Default)]
pub struct RawInputHook {}

impl RawInputHook {
    pub fn new() -> Self {
        Self::default()
    }
}

impl InputHook for RawInputHook {
    fn start(&self, on_input: OnInput) -> Result<(), PortError> {
        let _ = on_input;
        todo!()
    }
    fn stop(&self) {
        todo!()
    }
}
