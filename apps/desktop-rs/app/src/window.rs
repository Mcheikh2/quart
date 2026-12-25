//! The timer window, 380 × 600 as drawn: no system frame (the page draws its own title bar).
//! It shows the app's own page and nothing else (`apps/desktop/src/main/windows/secure-window.ts`).

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
use tauri::{AppHandle, Manager, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::dev;
use crate::navigation::is_app_url;

pub const LABEL: &str = "main";

/// The browser's developer tools, shortcuts and right-click menu: for whoever develops Quart, never
/// in a release build.
const BROWSER_TOOLS: bool = cfg!(debug_assertions);

pub fn find(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(LABEL)
}

/// Makes the window, which shows itself once its page is there. Waits for the main thread: never
/// call it there.
pub fn open(app: &AppHandle) -> tauri::Result<()> {
    let dev_url = if tauri::is_dev() { app.config().build.dev_url.clone() } else { None };
    let shown = AtomicBool::new(false);
    let mut builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::default())
        .title("Quart")
        .inner_size(380.0, 600.0)
        .center()
        .resizable(false)
        .maximizable(false)
        .decorations(false)
        .background_color(Color(255, 255, 255, 255))
        .visible(false)
        .on_page_load(move |window, page| {
            // Only the first time: a page loaded again must not bring back a hidden window.
            if page.event() == PageLoadEvent::Finished && !shown.swap(true, Ordering::Relaxed) {
                show(&window);
            }
        })
        .on_navigation(move |url| is_app_url(url, dev_url.as_ref()))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .devtools(BROWSER_TOOLS)
        .browser_accelerator_keys(BROWSER_TOOLS)
        .general_autofill_enabled(false);
    if let Some(dir) = dev::data_dir() {
        builder = builder.data_directory(dir.join("WebView2"));
    }
    let window = builder.build()?;
    if !BROWSER_TOOLS {
        turn_off_context_menu(&window)?;
    }
    Ok(())
}

/// The browser's right-click menu (reload, save as, print…) has no place in the app.
#[cfg(windows)]
fn turn_off_context_menu(window: &WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|webview| {
        // SAFETY: Tauri runs this on the thread that made the webview, with its live controller.
        let done = unsafe {
            webview
                .controller()
                .CoreWebView2()
                .and_then(|view| view.Settings())
                .and_then(|settings| settings.SetAreDefaultContextMenusEnabled(false))
        };
        if let Err(e) = done {
            log::error!("The window's context menu could not be turned off: {e}");
        }
    })
}

#[cfg(not(windows))]
fn turn_off_context_menu(_window: &WebviewWindow) -> tauri::Result<()> {
    Ok(())
}

/// Brings the window to the front, whatever state it was left in.
pub fn show(window: &WebviewWindow) {
    let shown = window.unminimize().and_then(|()| window.show());
    page_follows(window);
    if let Err(e) = shown.and_then(|()| window.set_focus()) {
        log::error!("The window could not be shown: {e}");
    }
}

/// Takes the window off the screen; Quart goes on in the tray.
pub fn hide(window: &WebviewWindow) {
    if let Err(e) = window.hide() {
        log::error!("The window could not be hidden: {e}");
    }
    page_follows(window);
}

/// Tells the page whether its window can be seen: closed to the tray or minimised, it has nothing
/// to draw. WebView2 doesn't find out by itself.
pub fn page_follows(window: &WebviewWindow) {
    let page: &Webview = window.as_ref();
    let told = window.is_visible().and_then(|visible| {
        if !visible || window.is_minimized()? {
            return page.hide();
        }
        page.show()?;
        // A window that comes back gets the keyboard before its page can take it.
        if window.is_focused()? { page.set_focus() } else { Ok(()) }
    });
    if let Err(e) = told {
        log::error!("The page could not be told whether it is seen: {e}");
    }
}

#[cfg(test)]
mod tests {
    /// `cargo test --release` checks the half that matters.
    #[test]
    fn a_release_build_can_never_open_the_browsers_tools_development_can() {
        assert_eq!(super::BROWSER_TOOLS, cfg!(debug_assertions));
        // Without this feature of Tauri's, a release build cannot open them whatever the window asks.
        let manifest = include_str!("../Cargo.toml");
        assert!(!manifest.contains("\"devtools\""));
    }
}
