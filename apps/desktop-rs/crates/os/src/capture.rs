//! A picture of each display.

use async_trait::async_trait;
use quart_core::ports::{Capture, PortError, ScreenCapturer};

/// Captures away from the engine's thread.
#[derive(Debug, Clone, Copy, Default)]
pub struct GdiCapturer;

#[async_trait(?Send)]
impl ScreenCapturer for GdiCapturer {
    async fn capture_all(&self) -> Result<Capture, PortError> {
        todo!()
    }
}
