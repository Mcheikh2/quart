//! The app in front.

use async_trait::async_trait;
use quart_core::ports::{AppSample, WindowSampler};

#[derive(Debug, Clone, Copy, Default)]
pub struct ActiveWindow;

#[async_trait(?Send)]
impl WindowSampler for ActiveWindow {
    async fn sample(&self, include_title: bool) -> Option<AppSample> {
        let _ = include_title;
        todo!()
    }
}
