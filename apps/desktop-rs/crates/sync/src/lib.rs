//! How the app talks to the Quart server.
//!
//! - [`client`]: the device API over HTTPS (`apps/desktop/src/main/api/client.ts`);
//! - [`engine`]: sends the outbox, one op at a time (`src/main/sync/sync-engine.ts`);
//! - [`images`]: downloads a screenshot's thumbnail (`src/main/api/fetch-image.ts`);
//! - [`token_store`]: keeps the device key encrypted on the disk (`src/main/auth/token-store.ts`).

pub mod client;
pub mod engine;
mod http;
pub mod images;
pub mod token_store;

pub use client::{ClientOptions, QuartClient};
pub use engine::{EngineDeps, SyncEngine, SyncError, backoff_ms};
pub use http::system_proxy;
pub use images::HttpImages;
pub use token_store::TokenStore;
