//! What every part of the Quart desktop app shares.
//!
//! - [`api`]: the device API's types and the checks made before anything is sent;
//! - [`outbox`]: the durable queue of everything the server hasn't confirmed yet;
//! - [`bridge`]: what the window shows and the commands it can send;
//! - [`ports`]: the interfaces between the tracker and the outside world (network, Windows, disk);
//! - [`task`] and [`schedule`]: work that runs to its end on its own, and work that repeats;
//! - [`i18n`] and [`format`]: the texts, in French and English;
//! - [`testing`] (feature `testing`): the fakes the other crates' tests share.
//!
//! The engine runs on one thread (a tokio current-thread runtime with a `LocalSet`), so its state
//! lives in `Rc`, `Cell` and `RefCell`. Code between two awaits is atomic, as it was in the
//! TypeScript app this was ported from.

pub mod api;
pub mod bridge;
pub mod config;
pub mod errors;
pub mod events;
pub mod format;
pub mod fs;
pub mod i18n;
pub mod ids;
pub mod outbox;
pub mod ports;
pub mod schedule;
pub mod server_url;
pub mod task;
#[cfg(feature = "testing")]
pub mod testing;
pub mod time;
pub mod timer_state;
