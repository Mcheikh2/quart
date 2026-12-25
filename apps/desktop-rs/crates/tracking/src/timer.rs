//! Owns "what is this device tracking".

use std::io;
use std::rc::Rc;

use quart_core::api::{EntryDto, Platform};
use quart_core::errors::ClientError;
use quart_core::events::SyncEvent;
use quart_core::outbox::{Outbox, OutboxError};
use quart_core::ports::{NewId, QuartApi};
use quart_core::schedule::Guard;
use quart_core::task::LocalFuture;
use quart_core::time::{Clock, Ms};
use quart_core::timer_state::{Running, TimerState};

use crate::timer_store::TimerStore;

/// When the person was last seen working on the running entry, if earlier than now: the start of
/// an idle prompt nobody answered. `None` when this device tracked until now.
pub type LastAlive = Rc<dyn Fn(&Running) -> Option<Ms>>;

pub struct TimerDeps {
    pub outbox: Rc<Outbox>,
    pub client: Rc<dyn QuartApi>,
    pub clock: Rc<dyn Clock>,
    pub store: Rc<dyn TimerStore>,
    pub new_id: NewId,
    pub platform: Platform,
    pub last_alive: Option<LastAlive>,
}

#[derive(Debug, thiserror::Error)]
pub enum TimerError {
    /// The change was not queued: nothing changed.
    #[error(transparent)]
    Outbox(#[from] OutboxError),
    /// The change is queued and in memory, but `timer.json` could not be written.
    #[error("the timer's state could not be saved: {0}")]
    Store(#[from] io::Error),
    /// A heartbeat the server refused.
    #[error(transparent)]
    Client(#[from] ClientError),
}

pub type TimerResult = Result<TimerState, TimerError>;

/// Every call takes its instant when it is made, not when its future is first polled, and runs to
/// its end even if nobody waits for it.
pub struct TimerService {
    deps: TimerDeps,
}

#[expect(unused_variables, reason = "not written yet")]
impl TimerService {
    pub fn new(deps: TimerDeps) -> Rc<Self> {
        Rc::new(Self { deps })
    }

    /// The session this service belongs to is over: from now on it changes nothing.
    pub fn detach(&self) {
        let _ = &self.deps;
        todo!()
    }

    /// Reads the saved state and reconciles it with the queued entry ops. Call it once before use.
    pub fn load(self: &Rc<Self>) -> LocalFuture<TimerResult> {
        todo!()
    }

    pub fn state(&self) -> TimerState {
        todo!()
    }

    /// Tells `listener` of each change until the guard is dropped.
    pub fn on_change(&self, listener: Rc<dyn Fn(&TimerState)>) -> Guard {
        todo!()
    }

    /// Starts tracking; while running this is `switch_to`.
    pub fn start(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) -> LocalFuture<TimerResult> {
        todo!()
    }

    /// Stops at `at` (default: the moment of the call). Already stopped: nothing is queued.
    pub fn stop(self: &Rc<Self>, at: Option<Ms>) -> LocalFuture<TimerResult> {
        todo!()
    }

    /// Closes the running entry and opens a new one at the same instant.
    pub fn switch_to(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) -> LocalFuture<TimerResult> {
        todo!()
    }

    /// Compares the local state with the server's.
    pub fn reconcile(self: &Rc<Self>) -> LocalFuture<TimerResult> {
        todo!()
    }

    /// Tells the server the timer runs; being offline is fine.
    pub fn heartbeat(self: &Rc<Self>) -> LocalFuture<Result<(), TimerError>> {
        todo!()
    }

    pub fn on_sync_event(self: &Rc<Self>, event: &SyncEvent) -> LocalFuture<Result<(), TimerError>> {
        todo!()
    }
}

/// The running server entry `x` is this device's own continuation of the entry `entry_id` (a trim
/// or a split), not another machine's timer. `stopped_at`: the person's stop of that entry, for a
/// stop. `stale`: that entry as the server stores it now.
#[expect(unused_variables, reason = "not written yet")]
pub fn is_own_tail(x: &EntryDto, entry_id: &str, stopped_at: Option<&str>, stale: Option<&EntryDto>) -> bool {
    todo!()
}
