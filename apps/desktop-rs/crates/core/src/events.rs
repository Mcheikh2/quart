//! What the sync engine tells the rest of the app.

use crate::api::EntryDto;

/// Why a queued item was given up for good.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DropReason {
    EntryClosed,
    Overlap,
    BackfillWindow,
    BlockOutsideEntry,
    Validation,
    /// A block whose entry the server doesn't know and that no queued op will create.
    NotFound,
    ScreenshotLimit,
    ScreenshotsDisabled,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncEvent {
    /// Sync is paused until `resume()`; the op stays queued.
    SignedOut,
    /// Sync is paused until `resume()`, except for stops of entries the server holds.
    CompanyReadOnly,
    /// Queued items the server refused for good (or, for `BackfillWindow`, that it would refuse).
    Dropped { reason: DropReason, count: usize },
    /// An entry change was refused, or ignored; this is the entry as the server stores it.
    EntryReconciled { entry: EntryDto },
    /// The server's running entry (`None` when no timer runs), fetched because `stale_entry_id`
    /// turned out closed or trimmed on the server. `stale_entry` is that entry as stored now
    /// (`None` when the server has none), so the timer can tell this device's own split tail
    /// ([`crate::api::is_split_tail`]) from another machine's timer. The timer adopts `entry` only
    /// if the entry it runs locally is `stale_entry_id`.
    RunningAdopted { stale_entry_id: String, entry: Option<EntryDto>, stale_entry: Option<EntryDto> },
}

/// What one `tick()` of the sync engine did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TickResult {
    /// Nothing queued.
    Idle,
    /// An op was settled (sent, dropped or rewritten); call again for the next.
    Progress,
    /// The op to send next waits for its next attempt.
    Backoff,
    /// Signed out, or company read-only with no stop left to send.
    Paused,
}
