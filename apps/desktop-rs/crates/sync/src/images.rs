//! Downloads a screenshot's thumbnail from its signed link.

use std::time::Duration;

use async_trait::async_trait;
use quart_core::ports::{FetchedImage, ImageFetcher, PortError};
use reqwest::header::CONTENT_TYPE;

use crate::http;

const IMAGE_TYPES: [&str; 3] = ["image/webp", "image/png", "image/jpeg"];

/// Only webp, png or jpeg, at most `max_bytes`, within `timeout`: the body is read as a stream and
/// abandoned as soon as it passes the limit, whether or not the server declared a length.
pub struct HttpImages {
    max_bytes: usize,
    timeout: Duration,
}

impl HttpImages {
    pub fn new(max_bytes: usize, timeout: Duration) -> Self {
        Self { max_bytes, timeout }
    }
}

#[async_trait(?Send)]
impl ImageFetcher for HttpImages {
    async fn fetch(&self, url: &str) -> Result<FetchedImage, PortError> {
        let client = http::client().ok_or("Thumbnail request failed")?;
        // Returning early drops the response, which closes the connection.
        let mut response = client.get(url).timeout(self.timeout).send().await.map_err(|e| failed(&e))?;
        if !response.status().is_success() {
            return Err(format!("Thumbnail request answered {}", response.status().as_u16()).into());
        }
        let content_type = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
        if !is_image(&content_type) {
            return Err("The thumbnail is not an image".into());
        }
        if response.content_length().is_some_and(|n| n > self.max_bytes as u64) {
            return Err("Thumbnail too large".into());
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| failed(&e))? {
            if bytes.len() + chunk.len() > self.max_bytes {
                return Err("Thumbnail too large".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(FetchedImage { content_type, bytes })
    }
}

fn is_image(content_type: &str) -> bool {
    let kind = content_type.split(';').next().unwrap_or_default().trim();
    IMAGE_TYPES.iter().any(|t| t.eq_ignore_ascii_case(kind))
}

/// Never reqwest's own message: it holds the signed link.
fn failed(e: &reqwest::Error) -> &'static str {
    if e.is_timeout() { "Thumbnail request timed out" } else { "Thumbnail request failed" }
}
