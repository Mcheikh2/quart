//! One picture of all displays and its thumbnail, as WebP within the server's size limits.

use std::collections::HashMap;

use async_trait::async_trait;
use fast_image_resize::images::{CroppedImageMut, Image, ImageRef};
use fast_image_resize::{FilterType, IntoImageViewMut, PixelType, ResizeAlg, ResizeOptions, Resizer};
use quart_core::api::{MAX_SCREENSHOT_BYTES, MAX_THUMB_BYTES};
use quart_core::ports::{CompositeLayout, DisplayImage, EncodedShot, PortError, ShotEncoder};

use crate::blur::blur;

const THUMB_WIDTH: u32 = 320;
const QUALITIES: [f32; 6] = [80.0, 70.0, 60.0, 50.0, 40.0, 30.0];
const THUMB_QUALITIES: [f32; 6] = [60.0, 50.0, 40.0, 30.0, 20.0, 10.0];
const MIN_WIDTH: u32 = 320;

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
        tokio::task::spawn_blocking(move || encode_shot(images, &layout, blur)).await?
    }
}

/// Composes the picture (a black canvas, each display resized into its tile), blurs it when asked,
/// then encodes it. An error when a display's image is broken or a size limit can't be met.
fn encode_shot(images: HashMap<String, DisplayImage>, layout: &CompositeLayout, blurred: bool) -> Result<EncodedShot, PortError> {
    if layout.width < 1 || layout.height < 1 || layout.tiles.is_empty() {
        return Err("empty layout".into());
    }
    let mut picture = compose(&images, layout)?;
    // Several times larger than the composed picture.
    drop(images);
    // Before anything is encoded: neither the picture nor its thumbnail comes from sharp pixels.
    if blurred {
        picture.rgba = blur(picture.rgba, picture.width as usize);
    }
    let (full, width, height) = encode_full(&picture)?;
    let thumb = encode_thumb(&picture)?;
    Ok(EncodedShot { full, thumb, width, height })
}

/// Lower qualities first, then smaller sizes, until it fits.
fn encode_full(picture: &Picture) -> Result<(Vec<u8>, u32, u32), PortError> {
    if let Some(full) = picture.webp_within(MAX_SCREENSHOT_BYTES, &QUALITIES)? {
        return Ok((full, picture.width, picture.height));
    }
    let (mut width, mut height) = (picture.width, picture.height);
    loop {
        width = scaled(width, 0.75);
        height = scaled(height, 0.75).max(1);
        if width < MIN_WIDTH {
            return Err("cannot meet full-size byte cap".into());
        }
        if let Some(full) = picture.resized(width, height)?.webp_within(MAX_SCREENSHOT_BYTES, &QUALITIES)? {
            return Ok((full, width, height));
        }
    }
}

fn encode_thumb(picture: &Picture) -> Result<Vec<u8>, PortError> {
    let width = THUMB_WIDTH.min(picture.width);
    let height = scaled(picture.height, f64::from(width) / f64::from(picture.width)).max(1);
    let thumb = picture.resized(width, height)?.webp_within(MAX_THUMB_BYTES, &THUMB_QUALITIES)?;
    thumb.ok_or_else(|| "cannot meet thumbnail byte cap".into())
}

fn scaled(length: u32, by: f64) -> u32 {
    (f64::from(length) * by).round() as u32
}

/// An opaque picture: red, green, blue, 255.
struct Picture {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

fn compose(images: &HashMap<String, DisplayImage>, layout: &CompositeLayout) -> Result<Picture, PortError> {
    let mut canvas = Image::new(layout.width, layout.height, PixelType::U8x4);
    let mut drawn = false;
    for tile in &layout.tiles {
        let Some(image) = images.get(&tile.id) else { continue };
        if image.width == 0 || image.height == 0 || image.bgrx.len() != image.width as usize * image.height as usize * 4 {
            return Err("a display's image is broken".into());
        }
        let mut place = CroppedImageMut::new(&mut canvas, tile.left, tile.top, tile.width, tile.height)?;
        resize((image.width, image.height, &image.bgrx), &mut place)?;
        drawn = true;
    }
    if !drawn {
        return Err("no images for layout".into());
    }
    let mut rgba = canvas.into_vec();
    for pixel in rgba.as_chunks_mut::<4>().0 {
        let [blue, green, red, _] = *pixel;
        *pixel = [red, green, blue, 255];
    }
    Ok(Picture { width: layout.width, height: layout.height, rgba })
}

impl Picture {
    fn resized(&self, width: u32, height: u32) -> Result<Self, PortError> {
        let mut smaller = Image::new(width, height, PixelType::U8x4);
        resize((self.width, self.height, &self.rgba), &mut smaller)?;
        Ok(Self { width, height, rgba: smaller.into_vec() })
    }

    /// At the first of these qualities that gives at most `limit` bytes; `None` when none does.
    fn webp_within(&self, limit: usize, qualities: &[f32]) -> Result<Option<Vec<u8>>, PortError> {
        let encoder = webp::Encoder::from_rgba(&self.rgba, self.width, self.height);
        for quality in qualities {
            let encoded = encoder.encode_simple(false, *quality).map_err(|e| format!("encode failed: {e:?}"))?;
            if encoded.len() <= limit {
                return Ok(Some(encoded.to_vec()));
            }
        }
        Ok(None)
    }
}

/// Fills `into` with the whole picture (width, height, 4 bytes per pixel, each on its own).
fn resize((width, height, pixels): (u32, u32, &[u8]), into: &mut impl IntoImageViewMut) -> Result<(), PortError> {
    let from = ImageRef::new(width, height, pixels, PixelType::U8x4)?;
    // The fourth byte is no transparency: a captured display leaves anything there.
    let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3)).use_alpha(false);
    Ok(Resizer::new().resize(&from, into, &options)?)
}
