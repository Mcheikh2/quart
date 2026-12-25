//! What this build carries, checked and fixed by the build script (`quart_core::config`).

use quart_core::config::UpdateFeed;

pub const API_URL: &str = env!("QUART_BUILD_API_URL");
pub const SELLER_CONTACT: &str = env!("QUART_BUILD_SELLER_CONTACT");

/// `None`: updates are off.
pub fn update_feed() -> Option<UpdateFeed> {
    let (url, public_key) = (env!("QUART_BUILD_UPDATE_URL"), env!("QUART_BUILD_UPDATE_PUBKEY"));
    (!url.is_empty()).then(|| UpdateFeed { url: url.to_owned(), public_key: public_key.to_owned() })
}
