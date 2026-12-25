//! A picture of each display.

use std::ffi::c_void;

use async_trait::async_trait;
use quart_core::ports::{Bounds, Capture, DisplayImage, DisplayInfo, PortError, ScreenCapturer};
use windows::Win32::Foundation::{LPARAM, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS, DeleteDC,
    DeleteObject, EnumDisplayMonitors, GdiFlush, GetDC, GetMonitorInfoW, HBITMAP, HDC, HGDIOBJ, HMONITOR, MONITORINFO,
    MONITORINFOEXW, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext,
};
use windows::core::{BOOL, Error};

/// Captures away from the engine's thread.
#[derive(Debug, Clone, Copy, Default)]
pub struct GdiCapturer;

#[async_trait(?Send)]
impl ScreenCapturer for GdiCapturer {
    async fn capture_all(&self) -> Result<Capture, PortError> {
        tokio::task::spawn_blocking(capture_now).await?
    }
}

/// A display that can't be captured is logged and left out. With none left the result is empty,
/// and the tracker says that the capture failed instead of skipping silently.
fn capture_now() -> Result<Capture, PortError> {
    let _real_pixels = RealPixels::new();
    let displays = displays()?;
    let screen = ScreenDc::new()?;
    let mut capture = Capture::default();
    for display in displays {
        let Bounds { x, y, width, height } = display.bounds;
        match grab(&screen, display.bounds) {
            Ok(image) => {
                capture.images.insert(display.id.clone(), image);
                capture.displays.push(display);
            }
            Err(error) => log::warn!("capture: the display of {width}x{height} at {x},{y} failed: {error}"),
        }
    }
    Ok(capture)
}

/// Makes this thread see the desktop in real pixels, whatever the program's own DPI mode, then
/// puts back what was: the thread is one of a pool.
struct RealPixels(DPI_AWARENESS_CONTEXT);

impl RealPixels {
    fn new() -> Self {
        // SAFETY: a constant Windows defines; it changes this thread only.
        Self(unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) })
    }
}

impl Drop for RealPixels {
    fn drop(&mut self) {
        // SAFETY: the context Windows gave for this same thread.
        unsafe { SetThreadDpiAwarenessContext(self.0) };
    }
}

/* ---------- which displays ---------- */

fn displays() -> Result<Vec<DisplayInfo>, Error> {
    let mut monitors: Vec<HMONITOR> = Vec::new();
    let list = LPARAM(&raw mut monitors as isize);
    // SAFETY: `monitors` outlives the call, and `add_monitor` is the only one to use the pointer.
    unsafe { EnumDisplayMonitors(None, None, Some(add_monitor), list) }.ok()?;
    // One unplugged since then has no bounds any more.
    Ok(monitors.into_iter().filter_map(display_of).collect())
}

extern "system" fn add_monitor(monitor: HMONITOR, _: HDC, _: *mut RECT, list: LPARAM) -> BOOL {
    // SAFETY: `displays` passes its own Vec, alive and used by nothing else meanwhile.
    unsafe { &mut *(list.0 as *mut Vec<HMONITOR>) }.push(monitor);
    true.into()
}

fn display_of(monitor: HMONITOR) -> Option<DisplayInfo> {
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = size_of::<MONITORINFOEXW>() as u32;
    // SAFETY: cbSize says this is the longer structure, which starts with the shorter one.
    if !unsafe { GetMonitorInfoW(monitor, (&raw mut info).cast::<MONITORINFO>()) }.as_bool() {
        return None;
    }
    let RECT { left, top, right, bottom } = info.monitorInfo.rcMonitor;
    let end = info.szDevice.iter().position(|unit| *unit == 0).unwrap_or(info.szDevice.len());
    Some(DisplayInfo {
        id: String::from_utf16_lossy(&info.szDevice[..end]),
        bounds: Bounds { x: left, y: top, width: right - left, height: bottom - top },
    })
}

/* ---------- its pixels ---------- */

/// The whole desktop, to read from.
struct ScreenDc(HDC);

impl ScreenDc {
    fn new() -> Result<Self, Error> {
        // SAFETY: no window means the screen.
        let dc = unsafe { GetDC(None) };
        if dc.is_invalid() { Err(Error::from_thread()) } else { Ok(Self(dc)) }
    }
}

impl Drop for ScreenDc {
    fn drop(&mut self) {
        // SAFETY: got from GetDC(None) on this thread, given back once.
        unsafe { ReleaseDC(None, self.0) };
    }
}

struct MemoryDc(HDC);

impl Drop for MemoryDc {
    fn drop(&mut self) {
        // SAFETY: made by CreateCompatibleDC for this owner, deleted once.
        let _ = unsafe { DeleteDC(self.0) };
    }
}

struct Bitmap(HBITMAP);

impl Drop for Bitmap {
    fn drop(&mut self) {
        // SAFETY: made by CreateDIBSection for this owner, deleted once and selected nowhere by then.
        let _ = unsafe { DeleteObject(self.0.into()) };
    }
}

/// Puts back what a device context held before the bitmap: a selected one can't be deleted.
struct Selection<'a> {
    into: &'a MemoryDc,
    before: HGDIOBJ,
}

impl Drop for Selection<'_> {
    fn drop(&mut self) {
        // SAFETY: the context is still alive (borrowed), and this object is the one it started with.
        unsafe { SelectObject(self.into.0, self.before) };
    }
}

fn grab(screen: &ScreenDc, bounds: Bounds) -> Result<DisplayImage, PortError> {
    let (Ok(width), Ok(height)) = (u32::try_from(bounds.width), u32::try_from(bounds.height)) else {
        return Err("it has no size".into());
    };
    let length = (width as usize).checked_mul(height as usize).and_then(|pixels| pixels.checked_mul(4));
    let Some(length) = length.filter(|bytes| *bytes > 0) else {
        return Err("it has no size".into());
    };

    // SAFETY: the screen's context is alive.
    let memory = MemoryDc(unsafe { CreateCompatibleDC(Some(screen.0)) });
    if memory.0.is_invalid() {
        return Err(Error::from_thread().into());
    }
    let format = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: bounds.width,
            // Negative: the first row is the top one.
            biHeight: -bounds.height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..BITMAPINFOHEADER::default()
        },
        ..BITMAPINFO::default()
    };
    let mut pixels: *mut c_void = std::ptr::null_mut();
    // SAFETY: `format` describes an uncompressed 32-bit picture, which needs no colour table.
    let bitmap = Bitmap(unsafe { CreateDIBSection(Some(memory.0), &format, DIB_RGB_COLORS, &mut pixels, None, 0) }?);
    if pixels.is_null() {
        return Err("Windows gave no memory for it".into());
    }
    // SAFETY: both are alive and belong to this thread.
    let before = unsafe { SelectObject(memory.0, bitmap.0.into()) };
    if before.is_invalid() {
        return Err("the bitmap can't be drawn on".into());
    }
    let _selection = Selection { into: &memory, before };
    // SAFETY: both contexts are alive; the bitmap is as large as what is copied.
    unsafe {
        BitBlt(memory.0, 0, 0, bounds.width, bounds.height, Some(screen.0), bounds.x, bounds.y, SRCCOPY | CAPTUREBLT)?;
        // Windows may put the copy off: the pixels are there after this.
        let _ = GdiFlush();
    }
    // SAFETY: a 32-bit bitmap has no padding, so it holds `length` bytes, and lives until the end.
    let bgrx = unsafe { std::slice::from_raw_parts(pixels.cast::<u8>(), length) }.to_vec();
    Ok(DisplayImage { width, height, bgrx })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_display_without_a_size_is_an_error() {
        let screen = ScreenDc::new().unwrap();
        for (width, height) in [(0, 100), (100, 0), (-1, 100), (i32::MAX, i32::MAX)] {
            assert!(grab(&screen, Bounds { x: 0, y: 0, width, height }).is_err(), "{width}x{height}");
        }
    }

    #[test]
    fn the_displays_are_named_and_measured_in_real_pixels() {
        let _real_pixels = RealPixels::new();
        let displays = displays().unwrap();
        let ids: std::collections::HashSet<_> = displays.iter().map(|d| &d.id).collect();
        assert_eq!(ids.len(), displays.len());
        for display in &displays {
            assert!(!display.id.is_empty());
            assert!(display.bounds.width > 0 && display.bounds.height > 0);
        }
    }
}
