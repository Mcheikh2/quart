//! Whether the server answers, learnt from every call the app makes to it, and what follows from
//! an answer it didn't want.
//!
//! When only some requests get through (a proxy that drops the large ones, a firewall that knows
//! the server but not its picture storage), every answer looks like the network coming back. The
//! TypeScript app then tries again at once each time, as fast as the network goes. Here the storage
//! has no say, and a return is acted on once a minute at most.

use std::cell::Cell;
use std::rc::{Rc, Weak};

use async_trait::async_trait;
use quart_core::api::{
    BlockUpload, BlocksUploadResponse, DeviceCodeRequest, DeviceLoginResponse, EntryDto, EntryUpsert, MeResponse, OwnSummary,
    Platform, RunningEntryResponse, ScreenshotDeleteResponse, ScreenshotDto, ScreenshotRegisterRequest, ScreenshotUploadRequest,
    ScreenshotUploadResponse, SignedUpload,
};
use quart_core::errors::{ClientError, ClientResult};
use quart_core::ports::QuartApi;
use quart_core::time::{MINUTE_MS, Ms};

use crate::Tracker;

pub(crate) struct Reach {
    pub online: Cell<bool>,
    /// The network came back and `act_on_return` hasn't acted on it yet.
    is_back: Cell<bool>,
    /// When it last did.
    acted_at: Cell<Option<Ms>>,
    /// The last answer from the server, and the last one with nothing left to send.
    reached_at: Cell<Option<Ms>>,
    pub last_sync_at: Cell<Option<Ms>>,
}

impl Default for Reach {
    fn default() -> Self {
        Self {
            online: Cell::new(true),
            is_back: Cell::default(),
            acted_at: Cell::default(),
            reached_at: Cell::default(),
            last_sync_at: Cell::default(),
        }
    }
}

/// Whether a call reached the server; `None` when nothing was sent.
fn reached<T>(result: &ClientResult<T>) -> Option<bool> {
    match result {
        Ok(_) | Err(ClientError::Api { .. }) => Some(true),
        Err(ClientError::Network(_)) => Some(false),
        Err(ClientError::Validation(_)) => None,
    }
}

impl Tracker {
    fn on_answer(self: &Rc<Self>, reached: bool) {
        if reached {
            self.on_reached();
        }
        self.set_online(reached);
    }

    /// The server answered: with nothing left to send, the device is in sync as of now.
    fn on_reached(&self) {
        let now = self.now();
        self.reach.reached_at.set(Some(now));
        if self.account.signed_in.get() && self.nothing_queued() {
            self.reach.last_sync_at.set(Some(now));
        }
    }

    /// After a pump: the queue is empty, so it was in sync at the last answer.
    pub(crate) fn mark_synced(&self) {
        if !self.account.signed_in.get() || !self.reach.online.get() || !self.nothing_queued() {
            return;
        }
        // `None` comes before any instant.
        self.reach.last_sync_at.set(self.reach.last_sync_at.get().max(self.reach.reached_at.get()));
    }

    fn nothing_queued(&self) -> bool {
        self.session().is_some_and(|s| s.outbox.size() == 0)
    }

    fn set_online(self: &Rc<Self>, reached: bool) {
        if self.reach.online.replace(reached) == reached {
            return;
        }
        self.reach.is_back.set(reached && self.account.signed_in.get());
        self.act_on_return();
        self.emit_view();
    }

    /// The network is back: sends what waits and checks the timer against the server, now or, less
    /// than a minute after the last time, at a later turn of the sync loop.
    pub(crate) fn act_on_return(self: &Rc<Self>) {
        let now = self.now();
        // A clock set back since doesn't hold it.
        let acted_just_now = self.reach.acted_at.get().is_some_and(|at| (at..at + MINUTE_MS).contains(&now));
        let Some(session) = self.session().filter(|_| self.reach.is_back.get() && !acted_just_now) else {
            return;
        };
        self.reach.is_back.set(false);
        self.reach.acted_at.set(Some(now));
        session.engine.wake();
        self.bg(self.pump_sync());
        self.bg_try(session.timer.reconcile());
    }

    /// A 401 anywhere signs out; 403 `company_read_only` stops; offline is expected; the rest is
    /// logged. An error answered to a previous session (`epoch`) acts on nothing.
    pub(crate) fn on_request_error(self: &Rc<Self>, e: &ClientError, what: &str, epoch: u64) {
        if epoch != self.account.epoch.get() {
            return;
        }
        if e.status() == Some(401) {
            self.bg_try(self.clone().on_signed_out_by_server(epoch));
        } else if e.is(403, "company_read_only") || e.is(403, "company_suspended") {
            self.bg_try(self.clone().on_read_only());
        } else if !e.is_network() {
            self.log(&format!("{what}: {e}"));
        }
    }
}

/// The API client, telling the tracker whether each call reached the server.
pub(crate) struct WatchedApi {
    inner: Rc<dyn QuartApi>,
    tracker: Weak<Tracker>,
}

impl WatchedApi {
    pub fn new(inner: Rc<dyn QuartApi>, tracker: Weak<Tracker>) -> Self {
        Self { inner, tracker }
    }

    /// Tells the tracker before whoever asked hears the answer.
    fn told<T>(&self, result: ClientResult<T>) -> ClientResult<T> {
        if let (Some(reached), Some(tracker)) = (reached(&result), self.tracker.upgrade()) {
            tracker.on_answer(reached);
        }
        result
    }
}

#[async_trait(?Send)]
impl QuartApi for WatchedApi {
    async fn ping(&self) -> ClientResult<()> {
        self.told(self.inner.ping().await)
    }
    async fn device_code(&self, request: &DeviceCodeRequest) -> ClientResult<DeviceLoginResponse> {
        self.told(self.inner.device_code(request).await)
    }
    async fn me(&self) -> ClientResult<MeResponse> {
        self.told(self.inner.me().await)
    }
    async fn own_summary(&self) -> ClientResult<OwnSummary> {
        self.told(self.inner.own_summary().await)
    }
    async fn upsert_entry(&self, id: &str, body: &EntryUpsert) -> ClientResult<EntryDto> {
        self.told(self.inner.upsert_entry(id, body).await)
    }
    async fn get_entry(&self, id: &str) -> ClientResult<EntryDto> {
        self.told(self.inner.get_entry(id).await)
    }
    async fn running(&self) -> ClientResult<RunningEntryResponse> {
        self.told(self.inner.running().await)
    }
    async fn upload_blocks(&self, blocks: &[BlockUpload]) -> ClientResult<BlocksUploadResponse> {
        self.told(self.inner.upload_blocks(blocks).await)
    }
    async fn heartbeat(&self, platform: Platform) -> ClientResult<()> {
        self.told(self.inner.heartbeat(platform).await)
    }
    async fn request_screenshot_upload(&self, request: &ScreenshotUploadRequest) -> ClientResult<ScreenshotUploadResponse> {
        self.told(self.inner.request_screenshot_upload(request).await)
    }
    async fn put_object(&self, to: &SignedUpload, bytes: Vec<u8>) -> ClientResult<()> {
        // Not the server: a storage that can't be reached doesn't make the app offline.
        self.inner.put_object(to, bytes).await
    }
    async fn register_screenshot(&self, request: &ScreenshotRegisterRequest) -> ClientResult<ScreenshotDto> {
        self.told(self.inner.register_screenshot(request).await)
    }
    async fn list_screenshots(&self, day: &str) -> ClientResult<Vec<ScreenshotDto>> {
        self.told(self.inner.list_screenshots(day).await)
    }
    async fn delete_screenshot(&self, id: &str) -> ClientResult<ScreenshotDeleteResponse> {
        self.told(self.inner.delete_screenshot(id).await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refusal_is_still_an_answer() {
        assert_eq!(reached(&Ok(())), Some(true));
        assert_eq!(reached::<()>(&Err(ClientError::api(503, "unavailable"))), Some(true));
        assert_eq!(reached::<()>(&Err(ClientError::network("offline"))), Some(false));
        assert_eq!(reached::<()>(&Err(ClientError::Validation("Invalid entry".into()))), None);
    }
}
