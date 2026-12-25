//! The screen capture, without looking at the screen: sizes and handles only. The pixels are
//! dropped, never written anywhere. Alone in its program, so that the handles counted are its own.
#![cfg(windows)]

use std::sync::{Mutex, MutexGuard, PoisonError};

use quart_core::ports::{Capture, ScreenCapturer};
use quart_core::testing::run;
use quart_os::GdiCapturer;
use windows::Win32::System::Threading::{GR_GDIOBJECTS, GR_USEROBJECTS, GetCurrentProcess, GetGuiResources};

/// One at a time.
fn alone() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    TURN.lock().unwrap_or_else(PoisonError::into_inner)
}

fn capture() -> Capture {
    run(GdiCapturer.capture_all()).unwrap()
}

/// How many drawing and window objects this program holds.
fn handles() -> (u32, u32) {
    // SAFETY: this program's own handle, which needs no closing.
    unsafe { (GetGuiResources(GetCurrentProcess(), GR_GDIOBJECTS), GetGuiResources(GetCurrentProcess(), GR_USEROBJECTS)) }
}

#[test]
fn a_capture_leaves_no_handle_behind() {
    let _alone = alone();
    // The first one may load what Windows then keeps.
    drop(capture());
    let before = handles();
    for _ in 0..3 {
        drop(capture());
        assert_eq!(handles(), before);
    }
}

#[test]
fn an_image_is_as_large_as_its_display() {
    let _alone = alone();
    let capture = capture();
    assert_eq!(capture.images.len(), capture.displays.len());
    for display in &capture.displays {
        let image = &capture.images[&display.id];
        assert_eq!((image.width as i32, image.height as i32), (display.bounds.width, display.bounds.height));
        assert_eq!(image.bgrx.len(), image.width as usize * image.height as usize * 4);
    }
}

#[test]
#[ignore = "needs an unlocked session with a screen that shows something"]
fn every_display_shows_more_than_one_colour() {
    let _alone = alone();
    let capture = capture();
    assert!(!capture.displays.is_empty());
    for display in &capture.displays {
        let pixels = capture.images[&display.id].bgrx.as_chunks::<4>().0;
        // Told as yes or no: a failure must not print what the screen shows.
        let plain = pixels.iter().all(|pixel| pixel[..3] == pixels[0][..3]);
        assert!(!plain, "a display of {}x{} is all one colour", display.bounds.width, display.bounds.height);
    }
}
