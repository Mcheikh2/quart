//! Quart for Windows: the window, the tray, the engine that tracks, and how they end.
//!
//! `Quart.exe --smoke` only checks that this build's parts work here (`smoke.rs`).

// A release build opens no console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod args;
mod built;
#[cfg(test)]
mod command_mapping;
#[cfg(test)]
mod command_names;
mod commands;
mod dev;
mod engine;
mod lifecycle;
mod logging;
mod navigation;
mod shell;
mod smoke;
#[cfg(test)]
mod test_views;
mod tracking;
mod tray;
mod tray_icons;
mod tray_menu;
mod updater;
mod window;

fn main() {
    logging::init();
    if std::env::args().any(|arg| arg == "--smoke") {
        std::process::exit(smoke::run());
    }
    if let Err(e) = app::run() {
        log::error!("Quart could not start: {e}");
        std::process::exit(1);
    }
}
