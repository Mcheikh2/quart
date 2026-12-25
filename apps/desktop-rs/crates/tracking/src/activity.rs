//! Per-block activity counters.

use quart_core::api::BlockUpload;
use quart_core::ports::{AppSample, InputKind};
use quart_core::time::Ms;

pub struct ActivityAccumulator {
    /// Length of a block, in seconds.
    size: i64,
}

#[expect(unused_variables, reason = "not written yet")]
impl ActivityAccumulator {
    pub fn new(block_seconds: i64) -> Self {
        Self { size: block_seconds }
    }

    pub fn set_tracking(&mut self, on: bool, at: Ms) {
        let _ = self.size;
        todo!()
    }

    pub fn on_input(&mut self, kind: InputKind, at: Ms) {
        todo!()
    }

    pub fn on_idle_span(&mut self, from: Ms, to: Ms) {
        todo!()
    }

    /// `sample` was in front for the `seconds` before `at`.
    pub fn on_app_sample(&mut self, sample: &AppSample, at: Ms, seconds: f64) {
        todo!()
    }

    pub fn flush(&mut self, block_start: Ms, entry_id: &str, until: Ms) -> Option<BlockUpload> {
        todo!()
    }

    /// Blocks with tracked time that have not been completely flushed, oldest first.
    pub fn open_block_starts(&self) -> Vec<Ms> {
        todo!()
    }
}
