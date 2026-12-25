//! One picture of all displays and its thumbnail, as WebP within the server's size limits.

use std::collections::HashMap;

use async_trait::async_trait;
use quart_core::ports::{CompositeLayout, DisplayImage, EncodedShot, PortError, ShotEncoder};

/// Encodes away from the engine's thread.
#[derive(Debug, Clone, Copy, Default)]
pub struct WebpEncoder;

#[async_trait(?Send)]
impl ShotEncoder for WebpEncoder {
    async fn encode(
        &self,
        images: HashMap<String, DisplayImage>,
        layout: CompositeLayout,
        blur: bool,
    ) -> Result<EncodedShot, PortError> {
        let _ = (images, layout, blur);
        todo!()
    }
}
