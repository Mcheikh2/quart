//! Downloads a screenshot's thumbnail from its signed link.

use async_trait::async_trait;
use quart_core::ports::{FetchedImage, ImageFetcher, PortError};

/// Only webp, png or jpeg, at most `max_bytes`, within `timeout`: the body is read as a stream and
/// abandoned as soon as it passes the limit.
pub struct HttpImages {
    max_bytes: usize,
    timeout: std::time::Duration,
}

impl HttpImages {
    pub fn new(max_bytes: usize, timeout: std::time::Duration) -> Self {
        Self { max_bytes, timeout }
    }
}

#[async_trait(?Send)]
impl ImageFetcher for HttpImages {
    async fn fetch(&self, url: &str) -> Result<FetchedImage, PortError> {
        let _ = (url, self.max_bytes, self.timeout);
        todo!()
    }
}
