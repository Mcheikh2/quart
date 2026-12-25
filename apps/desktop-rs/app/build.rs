//! Fixes the addresses this build carries (a wrong one fails the build) and tells Tauri which
//! commands exist, so that the window may call only those its capability allows.

use quart_core::config::build_config;
use tauri_build::{AppManifest, Attributes};

#[path = "src/command_names.rs"]
mod command_names;

fn main() {
    let config = build_config(|name| {
        println!("cargo:rerun-if-env-changed={name}");
        std::env::var(name).ok()
    })
    .unwrap_or_else(|e| panic!("{e}"));

    let (update_url, update_key) = config.update.map(|u| (u.url, u.public_key)).unwrap_or_default();
    for (name, value) in [
        ("QUART_BUILD_API_URL", &config.api_url),
        ("QUART_BUILD_UPDATE_URL", &update_url),
        ("QUART_BUILD_UPDATE_PUBKEY", &update_key),
        ("QUART_BUILD_SELLER_CONTACT", &config.seller_contact),
    ] {
        // Cargo reads one line per setting: the rest of a longer value would be lost in silence.
        assert!(!value.contains(['\r', '\n']), "{name} must be a single line");
        println!("cargo:rustc-env={name}={value}");
    }

    let manifest = AppManifest::new().commands(&command_names::COMMANDS);
    tauri_build::try_build(Attributes::new().app_manifest(manifest)).unwrap_or_else(|e| panic!("{e:#}"));
}
