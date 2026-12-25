//! Sends the outbox to the server in order, one op per `tick()`.

use std::rc::Rc;

use quart_core::events::{SyncEvent, TickResult};
use quart_core::fs::FileSystem;
use quart_core::outbox::{Outbox, OutboxError};
use quart_core::ports::QuartApi;
use quart_core::task::LocalFuture;
use quart_core::time::{Clock, Ms};

pub struct EngineDeps {
    pub outbox: Rc<Outbox>,
    pub client: Rc<dyn QuartApi>,
    pub clock: Rc<dyn Clock>,
    /// Reads a waiting screenshot's files, and removes them once they are sent.
    pub fs: Rc<dyn FileSystem>,
    /// Told what came out of a tick, once the outbox holds it.
    pub on_event: Rc<dyn Fn(SyncEvent)>,
}

/// The outbox could not be written: nothing of the tick was kept, and no event was sent.
#[derive(Debug, Clone, thiserror::Error)]
#[error("{0}")]
pub struct SyncError(pub Rc<OutboxError>);

pub struct SyncEngine {
    deps: EngineDeps,
}

/// 1 s, 2 s, 4 s … capped at 300 s, by the failed attempts so far.
pub fn backoff_ms(attempts: u32) -> Ms {
    let _ = attempts;
    todo!()
}

impl SyncEngine {
    pub fn new(deps: EngineDeps) -> Rc<Self> {
        Rc::new(Self { deps })
    }

    /// Settles at most one op. Calls made while one runs share it, so an op is never sent twice at
    /// once. The run goes to its end even if nobody waits for it.
    pub fn tick(self: &Rc<Self>) -> LocalFuture<Result<TickResult, SyncError>> {
        let _ = &self.deps;
        todo!()
    }

    /// Restarts a paused engine (after a new sign-in, or when the company can write again).
    pub fn resume(&self) {
        todo!()
    }

    /// The network is back or the machine woke: the next `tick()` sends its op at once.
    pub fn wake(&self) {
        todo!()
    }
}
