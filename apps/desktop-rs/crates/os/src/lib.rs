//! What Quart needs of Windows. Everything a crate outside sees is safe; the Win32 calls stay here.
//!
//! - [`input`]: counts that a key or the mouse was used, never which key or where;
//! - [`active_window`]: the name of the app in front, and its title only when asked;
//! - [`capture`]: a picture of each display; [`encode`]: one WebP picture and its thumbnail;
//! - [`system_window`]: sleep, lock, setting changes and the end of the Windows session;
//! - [`cipher`]: encryption for this Windows user (DPAPI);
//! - [`system`]: the computer's name, the person's language, the taskbar's theme, opening a page.

mod blur;
pub mod encode;

#[cfg(windows)]
pub mod active_window;
#[cfg(windows)]
pub mod capture;
#[cfg(windows)]
pub mod cipher;
#[cfg(windows)]
mod deliver;
#[cfg(windows)]
mod hidden_window;
#[cfg(windows)]
pub mod input;
#[cfg(windows)]
pub mod system;
#[cfg(windows)]
pub mod system_window;

pub use encode::WebpEncoder;
#[cfg(windows)]
pub use {
    active_window::ActiveWindow,
    capture::GdiCapturer,
    cipher::Dpapi,
    input::RawInputHook,
    system_window::{PowerEvents, SystemHandlers, SystemWindow, power_events},
};
