//! `apps/desktop/test/encode.test.ts`. The pictures are drawn, and read back with libwebp.

use std::collections::HashMap;
use std::time::Instant;

use quart_core::api::{MAX_SCREENSHOT_BYTES, MAX_THUMB_BYTES};
use quart_core::ports::{CompositeLayout, DisplayImage, EncodedShot, PortError, ShotEncoder, Tile};
use quart_core::testing::run;
use quart_os::WebpEncoder;

type Images = HashMap<String, DisplayImage>;

fn encode(images: Images, layout: CompositeLayout, blur: bool) -> Result<EncodedShot, PortError> {
    run(WebpEncoder.encode(images, layout, blur))
}

fn draw(width: u32, height: u32, mut at: impl FnMut(u32, u32) -> [u8; 3]) -> DisplayImage {
    let mut bgrx = Vec::with_capacity(width as usize * height as usize * 4);
    for y in 0..height {
        for x in 0..width {
            let [red, green, blue] = at(x, y);
            // The fourth byte is whatever the screen left there.
            bgrx.extend([blue, green, red, 0]);
        }
    }
    DisplayImage { width, height, bgrx }
}

/// Grey noise around the middle, the same at each run.
fn noisy(width: u32, height: u32, sigma: f64) -> DisplayImage {
    let mut state = 0x9e37_79b9_7f4a_7c15_u64;
    let mut random = move || {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state >> 11) as f64 / (1_u64 << 53) as f64
    };
    draw(width, height, |_, _| {
        let normal = (-2.0 * random().max(f64::MIN_POSITIVE).ln()).sqrt() * (std::f64::consts::TAU * random()).cos();
        [(128.0 + sigma * normal).clamp(0.0, 255.0) as u8; 3]
    })
}

/// White and black bars with sharp edges: a blur visibly changes them.
fn stripes(width: u32, height: u32) -> DisplayImage {
    draw(width, height, |x, _| if (x / 4) % 2 == 1 { [255; 3] } else { [0; 3] })
}

fn tile(id: &str, left: u32, top: u32, width: u32, height: u32) -> Tile {
    Tile { id: id.into(), left, top, width, height }
}

/// One display, `a`, at most 1920 px wide.
fn one_display(width: u32, height: u32) -> CompositeLayout {
    let scale = (1920.0 / f64::from(width)).min(1.0);
    let size = |length: u32| (f64::from(length) * scale).round() as u32;
    let (width, height) = (size(width), size(height));
    CompositeLayout { width, height, scale, tiles: vec![tile("a", 0, 0, width, height)] }
}

fn only(image: DisplayImage) -> Images {
    HashMap::from([("a".into(), image)])
}

/// Width, height, and red, green and blue for each pixel.
fn decode(webp: &[u8]) -> (u32, u32, Vec<[u8; 3]>) {
    let picture = webp::Decoder::new(webp).decode().expect("a WebP");
    assert!(!picture.is_alpha(), "a screenshot has no transparency");
    (picture.width(), picture.height(), picture.as_chunks::<3>().0.to_vec())
}

#[test]
fn a_webp_within_the_limits() {
    let out = encode(only(noisy(3840, 1080, 40.0)), one_display(3840, 1080), false).unwrap();
    let (width, height, _) = decode(&out.full);
    assert!(width <= 1920);
    assert_eq!((out.width, out.height), (width, height));
    assert!(out.full.len() <= MAX_SCREENSHOT_BYTES);
    assert_eq!(decode(&out.thumb).0, 320);
    assert!(out.thumb.len() <= MAX_THUMB_BYTES);
}

#[test]
fn each_display_goes_in_its_own_place() {
    let images =
        HashMap::from([("a".into(), draw(1200, 900, |_, _| [255, 0, 0])), ("b".into(), draw(1200, 900, |_, _| [0, 0, 255]))]);
    let tiles = vec![tile("a", 0, 0, 800, 600), tile("b", 800, 0, 800, 600)];
    let out = encode(images, CompositeLayout { width: 1600, height: 600, scale: 1.0, tiles }, false).unwrap();
    assert_eq!(out.width, 1600);
    let (_, _, pixels) = decode(&out.full);
    let at = |x: usize| pixels[300 * 1600 + x];
    assert!(at(100)[0] > 200 && at(100)[2] < 50, "red on the left");
    assert!(at(1500)[2] > 200 && at(1500)[0] < 50, "blue on the right");
}

#[test]
fn a_display_without_an_image_and_the_gaps_stay_black() {
    let tiles = vec![tile("a", 0, 0, 100, 100), tile("missing", 100, 0, 100, 100)];
    let layout = CompositeLayout { width: 200, height: 150, scale: 1.0, tiles };
    let out = encode(only(draw(100, 100, |_, _| [255; 3])), layout, false).unwrap();
    let (_, _, pixels) = decode(&out.full);
    assert!(pixels[50 * 200 + 50][0] > 240);
    assert!(pixels[50 * 200 + 150][0] < 15);
    assert!(pixels[130 * 200 + 50][0] < 15);
}

#[test]
fn a_blur_changes_the_picture_and_its_thumbnail() {
    let layout = one_display(1280, 400);
    let sharp = encode(only(stripes(1280, 400)), layout.clone(), false).unwrap();
    let blurred = encode(only(stripes(1280, 400)), layout, true).unwrap();
    let (_, _, a) = decode(&sharp.full);
    let (_, _, b) = decode(&blurred.full);
    let difference: u64 = a.as_flattened().iter().zip(b.as_flattened()).map(|(a, b)| u64::from(a.abs_diff(*b))).sum();
    assert!(difference / (a.as_flattened().len() as u64) > 20);
    // Nothing of the bars is left, in either. (At the edges the outer bar goes on, and shows.)
    for picture in [&blurred.full, &blurred.thumb] {
        let (width, _, pixels) = decode(picture);
        let row = width as usize;
        let inside = pixels.chunks_exact(row).flat_map(|line| &line[row / 10..row - row / 10]);
        let (low, high) = inside.fold((255, 0), |(low, high), p| (p[0].min(low), p[0].max(high)));
        assert!(high - low < 30, "{low} to {high}");
    }
    assert_ne!(decode(&sharp.thumb).2, decode(&blurred.thumb).2);
}

#[test]
fn a_small_desktop_is_not_enlarged() {
    let out = encode(only(stripes(200, 100)), one_display(200, 100), false).unwrap();
    assert_eq!((out.width, out.height), (200, 100));
    let (width, height, _) = decode(&out.thumb);
    assert_eq!((width, height), (200, 100));
}

#[test]
fn an_empty_layout_or_a_broken_image_is_an_error() {
    let error = |images, layout| encode(images, layout, false).unwrap_err().to_string();
    let good = || only(stripes(100, 100));
    assert_eq!(error(good(), CompositeLayout { scale: 1.0, ..CompositeLayout::default() }), "empty layout");
    assert_eq!(error(Images::new(), one_display(100, 100)), "no images for layout");
    for bgrx in [b"nope".to_vec(), Vec::new(), vec![0; 100 * 100 * 4 + 1]] {
        let broken = DisplayImage { width: 100, height: 100, bgrx };
        assert_eq!(error(only(broken), one_display(100, 100)), "a display's image is broken");
    }
    let outside = CompositeLayout { tiles: vec![tile("a", 50, 0, 100, 100)], ..one_display(100, 100) };
    assert!(encode(good(), outside, false).is_err());
}

/// What a person's screens look like to an encoder: flat windows, lines of text, a photo.
fn desktop(width: u32, height: u32) -> DisplayImage {
    draw(width, height, |x, y| {
        let window = (x / 640 + y / 540) % 3;
        let ink = y % 24 < 14 && (x * 7919 + (y / 24) * 104_729 + (x / 2) * (y / 3) * 31) % 11 < 4;
        match window {
            0 if ink => [40, 40, 48],
            0 => [255; 3],
            1 if ink => [210, 215, 220],
            1 => [30, 32, 40],
            _ => [(x % 640 * 255 / 640) as u8, (y % 540 * 255 / 540) as u8, ((x ^ y) % 256) as u8],
        }
    })
}

#[test]
#[ignore = "a measure, to run in release with --nocapture"]
fn how_long_it_takes() {
    let layout = one_display(3840, 1080);
    let kinds: [(&str, DisplayImage); 2] = [("desktop", desktop(3840, 1080)), ("noise", noisy(3840, 1080, 40.0))];
    for (name, image) in kinds {
        for blur in [false, true] {
            let mut times = Vec::new();
            let mut sizes = (0, 0);
            for _ in 0..5 {
                let images = only(image.clone());
                let start = Instant::now();
                let out = encode(images, layout.clone(), blur).unwrap();
                times.push(start.elapsed().as_millis());
                sizes = (out.full.len(), out.thumb.len());
            }
            times.sort_unstable();
            println!("{name}, blur {blur}: {times:?} ms, {sizes:?} bytes");
        }
    }
}
