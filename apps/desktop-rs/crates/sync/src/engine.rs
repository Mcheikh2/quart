//! Sends the outbox to the server in order, one op per `tick()`, and applies every answer of the
//! device API's contract (`packages/shared/src/api.ts`). Only the head op is ever sent, once its
//! `next_attempt_at` has come, so nothing overtakes a change that is waiting to retry. Each outcome
//! is written to the outbox in one atomic change before any event is sent.
//!
//! Pauses: signed out (401) sends nothing until `resume()`. Company read-only sends only stops (an
//! entry op with an end, for an entry the server holds), first queued first, because the server
//! still allows them and holding one back would leave the server's timer running; every other op
//! waits for `resume()`.

mod blocks;

use std::cell::{Cell, RefCell};
use std::io;
use std::rc::Rc;

use futures_util::future::{FutureExt, Shared, join, ready};
use quart_core::api::{
    BlockRejectionCode, BlockUpload, EntryDto, EntryUpsert, ScreenshotRegisterRequest, ScreenshotUploadRequest,
};
use quart_core::errors::{ClientError, ClientResult};
use quart_core::events::{DropReason, SyncEvent, TickResult};
use quart_core::fs::{FileSystem, remove_with_retry};
use quart_core::ids::same_id;
use quart_core::outbox::{OpPayload, Outbox, OutboxError, OutboxOp, ShotOp};
use quart_core::ports::QuartApi;
use quart_core::task::{LocalFuture, start};
use quart_core::time::{Clock, DAY_MS, Ms, SECOND_MS, parse_iso};

use blocks::{BlockVerdicts, StaleEntry};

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

const BACKOFF_CAP_MS: Ms = 300 * SECOND_MS;
/// New entries start at most 7 days back (the server's `MAX_BACKDATE_MS`).
const BACKFILL_MS: Ms = 7 * DAY_MS;

/// 1 s, 2 s, 4 s … capped at 300 s, by the failed attempts so far.
pub fn backoff_ms(attempts: u32) -> Ms {
    2_i64.checked_pow(attempts).and_then(|n| n.checked_mul(SECOND_MS)).map_or(BACKOFF_CAP_MS, |ms| ms.min(BACKOFF_CAP_MS))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pause {
    SignedOut,
    CompanyReadOnly,
}

type TickOutcome = Result<TickResult, SyncError>;

pub struct SyncEngine {
    deps: EngineDeps,
    paused_for: Cell<Option<Pause>>,
    woken: Cell<bool>,
    in_flight: RefCell<Option<Shared<LocalFuture<TickOutcome>>>>,
    /// Moves on at each `resume()`: a pause answered to a request sent before it is stale.
    generation: Cell<u64>,
}

/// Forgets the run in flight however it ends, before anyone waiting for it goes on.
struct RunEnds(Rc<SyncEngine>);

impl Drop for RunEnds {
    fn drop(&mut self) {
        self.0.in_flight.replace(None);
    }
}

/// How an op was settled, and what to tell once the outbox holds it.
struct Settled {
    result: TickResult,
    events: Vec<SyncEvent>,
}

impl Settled {
    fn quietly(result: TickResult) -> Self {
        Self { result, events: Vec::new() }
    }

    fn progress(events: Vec<SyncEvent>) -> Self {
        Self { result: TickResult::Progress, events }
    }
}

/// Why an op could not be settled.
enum Failure {
    Client(ClientError),
    /// A file or the outbox can't be used right now.
    Disk,
}

impl Failure {
    /// An answer that pauses the engine: signed out, or the company can't write.
    fn is_pause(&self) -> bool {
        matches!(self, Self::Client(e) if e.status() == Some(401) || e.is(403, "company_read_only"))
    }
}

impl From<ClientError> for Failure {
    fn from(e: ClientError) -> Self {
        Self::Client(e)
    }
}

impl From<OutboxError> for Failure {
    fn from(_: OutboxError) -> Self {
        Self::Disk
    }
}

impl From<io::Error> for Failure {
    fn from(_: io::Error) -> Self {
        Self::Disk
    }
}

impl SyncEngine {
    pub fn new(deps: EngineDeps) -> Rc<Self> {
        Rc::new(Self {
            deps,
            paused_for: Cell::default(),
            woken: Cell::default(),
            in_flight: RefCell::default(),
            generation: Cell::default(),
        })
    }

    /// Settles at most one op. Calls made while one runs share it, so an op is never sent twice at
    /// once. The run goes to its end even if nobody waits for it.
    pub fn tick(self: &Rc<Self>) -> LocalFuture<TickOutcome> {
        if let Some(run) = self.in_flight.borrow().clone() {
            return Box::pin(run);
        }
        // The op, the instant and the session are those of the call.
        let now = self.deps.clock.now();
        let op = match self.next_due(now) {
            Ok(op) => op,
            Err(nothing_to_send) => return Box::pin(ready(Ok(nothing_to_send))),
        };
        let generation = self.generation.get();
        let (engine, ends) = (self.clone(), RunEnds(self.clone()));
        let run = start(async move {
            let _ends = ends;
            engine.settle(&op, now, generation).await.map_err(|e| SyncError(Rc::new(e)))
        })
        .shared();
        self.in_flight.replace(Some(run.clone()));
        Box::pin(run)
    }

    /// Restarts a paused engine (after a new sign-in, or when the company can write again). A 401
    /// or read-only answer to a request sent before this call belongs to the previous session: it
    /// never pauses the engine again; its op is simply retried.
    pub fn resume(&self) {
        self.paused_for.set(None);
        self.generation.set(self.generation.get() + 1);
    }

    /// The network is back or the machine woke: the next `tick()` sends its op at once, ignoring
    /// that op's `next_attempt_at` (its attempt count, and so the next backoff, stays). A pause
    /// stays.
    pub fn wake(&self) {
        self.woken.set(true);
    }

    /// The op to send now, or why there is none.
    fn next_due(&self, now: Ms) -> Result<OutboxOp, TickResult> {
        let paused = self.paused_for.get();
        let op = match paused {
            Some(Pause::SignedOut) => return Err(TickResult::Paused),
            Some(Pause::CompanyReadOnly) => self.first_stop().ok_or(TickResult::Paused)?,
            None => self.deps.outbox.head().ok_or(TickResult::Idle)?,
        };
        let woken = self.woken.replace(false);
        let wait = op.due_at() - now;
        // Every wait is set at most BACKOFF_CAP_MS ahead; a longer one means the clock went back.
        if !woken && wait > 0 && wait <= BACKOFF_CAP_MS { Err(TickResult::Backoff) } else { Ok(op) }
    }

    /// The first queued stop of an entry the server holds.
    fn first_stop(&self) -> Option<OutboxOp> {
        let outbox = &self.deps.outbox;
        let is_stop = |op: &&OutboxOp| match &op.payload {
            OpPayload::Entry { entry_id, body } => body.ended_at.is_some() && outbox.is_entry_accepted(entry_id),
            _ => false,
        };
        outbox.list().iter().find(is_stop).cloned()
    }

    async fn settle(&self, op: &OutboxOp, now: Ms, generation: u64) -> Result<TickResult, OutboxError> {
        let settled = match self.process(op, now).await {
            Ok(settled) => settled,
            Err(e) if e.is_pause() && generation != self.generation.get() => return Ok(TickResult::Backoff),
            Err(e) => self.fail(op, e, now).await?,
        };
        for event in settled.events {
            (self.deps.on_event)(event);
        }
        Ok(settled.result)
    }

    async fn process(&self, op: &OutboxOp, now: Ms) -> Result<Settled, Failure> {
        match &op.payload {
            OpPayload::Entry { entry_id, body } => self.send_entry(op, entry_id, body, now).await,
            OpPayload::Blocks { blocks } => self.send_blocks(op, blocks, now).await,
            OpPayload::Screenshot(shot) => self.send_screenshot(op, shot).await,
        }
    }

    /// Answers every op kind shares; op-specific ones are handled before they get here.
    async fn fail(&self, op: &OutboxOp, failure: Failure, now: Ms) -> Result<Settled, OutboxError> {
        match failure {
            Failure::Client(ClientError::Api { status: 401, .. }) => {
                self.paused_for.set(Some(Pause::SignedOut));
                Ok(Settled { result: TickResult::Paused, events: vec![SyncEvent::SignedOut] })
            }
            Failure::Client(e) if e.is(403, "company_read_only") => {
                if self.paused_for.get() == Some(Pause::CompanyReadOnly) {
                    // A stop sent while read-only and still refused: retry it later, no second notice.
                    self.back_off(op, now).await?;
                    return Ok(Settled::quietly(TickResult::Paused));
                }
                self.paused_for.set(Some(Pause::CompanyReadOnly));
                Ok(Settled { result: TickResult::Paused, events: vec![SyncEvent::CompanyReadOnly] })
            }
            // No `{ error }` code: a CDN, WAF, proxy or edge page answered, not our API. Not a
            // verdict on the op, and dropping it could empty the whole queue in seconds.
            Failure::Client(ClientError::Api { status, code }) if !is_transient(status) && code != "unknown" => {
                // Any other 4xx is final: retrying it would loop forever.
                self.drop_op(op, drop_reason(&code)).await
            }
            // Refused by the client's own checks: nothing was sent and it would never pass.
            Failure::Client(ClientError::Validation(_)) => self.drop_op(op, DropReason::Validation).await,
            // Offline, timeout, a server in trouble, an unexpected answer, a file that can't be
            // read right now.
            Failure::Client(_) | Failure::Disk => {
                self.back_off(op, now).await?;
                Ok(Settled::quietly(TickResult::Backoff))
            }
        }
    }

    async fn back_off(&self, op: &OutboxOp, now: Ms) -> Result<(), OutboxError> {
        self.deps.outbox.reschedule(&op.id, now + backoff_ms(op.attempts)).await
    }

    async fn drop_op(&self, op: &OutboxOp, reason: DropReason) -> Result<Settled, OutboxError> {
        let count = match &op.payload {
            OpPayload::Entry { .. } => 1,
            OpPayload::Blocks { blocks } => blocks.len(),
            OpPayload::Screenshot(shot) => {
                self.remove_shot_files(shot).await;
                1
            }
        };
        self.deps.outbox.ack(&op.id, &[]).await?;
        Ok(Settled::progress(if count > 0 { vec![SyncEvent::Dropped { reason, count }] } else { Vec::new() }))
    }

    /* ---------- entries ---------- */

    async fn send_entry(&self, op: &OutboxOp, entry_id: &str, body: &EntryUpsert, now: Ms) -> Result<Settled, Failure> {
        let EngineDeps { client, outbox, .. } = &self.deps;
        // The server refuses NEW entries starting more than 7 days back: don't send them. An entry
        // it already holds is always sent (a stop after a long sleep): the server clamps it at 24 h.
        let too_old = parse_iso(&body.started_at).is_some_and(|start| start < now - BACKFILL_MS);
        if too_old && !outbox.is_entry_accepted(entry_id) {
            return Ok(self.drop_op(op, DropReason::BackfillWindow).await?);
        }

        let (reason, stored) = match client.upsert_entry(entry_id, body).await {
            Ok(saved) if body.ended_at.is_some() || saved.ended_at.is_none() => {
                outbox.ack(&op.id, &[entry_id.to_owned()]).await?;
                return Ok(Settled::quietly(TickResult::Progress));
            }
            // A running upsert answered with a closed entry: it was closed elsewhere.
            Ok(saved) => (DropReason::EntryClosed, Some(saved)),
            // A deletion may have closed or trimmed it (`ScreenshotDeleteResponse`).
            Err(e) if e.is(409, "entry_closed") => (DropReason::EntryClosed, self.stored_entry(entry_id).await?),
            Err(e) if e.is(422, "validation") => (DropReason::Validation, self.stored_entry(entry_id).await?),
            Err(e) => return Err(e.into()),
        };
        let running = self.server_running().await?;
        let held: Vec<String> = [&stored, &running].into_iter().flatten().map(|e| e.id.clone()).collect();
        outbox.ack(&op.id, &held).await?;

        let mut events = vec![SyncEvent::Dropped { reason, count: 1 }];
        events.extend(stored.clone().map(|entry| SyncEvent::EntryReconciled { entry }));
        events.push(SyncEvent::RunningAdopted { stale_entry_id: entry_id.to_owned(), entry: running, stale_entry: stored });
        Ok(Settled::progress(events))
    }

    /// The entry as the server stores it, or `None` when it has none.
    async fn stored_entry(&self, id: &str) -> ClientResult<Option<EntryDto>> {
        match self.deps.client.get_entry(id).await {
            Ok(entry) => Ok(Some(entry)),
            Err(e) if e.is(404, "not_found") => Ok(None),
            Err(e) => Err(e),
        }
    }

    async fn server_running(&self) -> ClientResult<Option<EntryDto>> {
        Ok(self.deps.client.running().await?.entry)
    }

    /* ---------- activity blocks ---------- */

    /// The op is settled once the answer arrives; [`BlockVerdicts`] says what becomes of each
    /// rejected block. If a request needed to decide fails, the whole op is retried later:
    /// re-sending blocks is safe.
    async fn send_blocks(&self, op: &OutboxOp, blocks: &[BlockUpload], now: Ms) -> Result<Settled, Failure> {
        let answer = self.deps.client.upload_blocks(blocks).await?;
        // Each rejected block once (its last code), in the answer's order.
        let mut rejected: Vec<(usize, BlockRejectionCode)> = Vec::new();
        for r in answer.rejected.iter().filter(|r| r.index < blocks.len()) {
            match rejected.iter_mut().find(|(index, _)| *index == r.index) {
                Some((_, code)) => *code = r.code,
                None => rejected.push((r.index, r.code)),
            }
        }

        let mut outside: Vec<&str> = Vec::new();
        for (index, _) in rejected.iter().filter(|(_, code)| *code == BlockRejectionCode::BlockOutsideEntry) {
            let id = blocks[*index].entry_id.as_str();
            if !outside.iter().any(|seen| same_id(seen, id)) {
                outside.push(id);
            }
        }
        let running = if outside.is_empty() { None } else { self.server_running().await? };
        let mut stale = Vec::new();
        for id in outside {
            stale.push(StaleEntry { sent_id: id.to_owned(), stored: self.stored_entry(id).await? });
        }

        let held: Vec<String> = running.iter().map(|e| e.id.clone()).collect();
        let verdicts = Rc::new(RefCell::new(BlockVerdicts::new(op, now, running, stale)));
        verdicts.borrow_mut().judge(blocks, &rejected);
        let rewrite = verdicts.clone();
        self.deps.outbox.edit(move |ops| rewrite.borrow_mut().rewrite(ops), &held).await?;

        let verdicts = verdicts.borrow();
        Ok(Settled { result: verdicts.result(), events: verdicts.events() })
    }

    /* ---------- screenshots ---------- */

    /// Upload link → PUT full → PUT thumbnail → register → delete the local files → ack. An id the
    /// server already stores (409 `screenshot_registered`), or local files already gone (deleted
    /// before a crash lost the ack), go straight to register, which is idempotent.
    async fn send_screenshot(&self, op: &OutboxOp, shot: &ShotOp) -> Result<Settled, Failure> {
        let client = &self.deps.client;
        if let Some((full, thumb)) = self.read_shot(shot).await? {
            let request = ScreenshotUploadRequest {
                screenshot_id: shot.screenshot_id.clone(),
                block_start: shot.block_start.clone(),
                taken_at: shot.taken_at.clone(),
                bytes: full.len(),
                thumb_bytes: thumb.len(),
                blurred: shot.blurred,
            };
            let links = match client.request_screenshot_upload(&request).await {
                Ok(links) => Some(links),
                Err(e) if e.is(409, "screenshot_registered") => None,
                Err(e) => return Err(e.into()),
            };
            if let Some(links) = links {
                let put = match client.put_object(&links.upload, full).await {
                    Ok(()) => client.put_object(&links.thumb_upload, thumb).await,
                    refused => refused,
                };
                match put {
                    Ok(()) => {}
                    // The storage's own refusal: never our session or company status, and final.
                    Err(ClientError::Api { status, .. }) if !is_transient(status) => {
                        return Ok(self.drop_op(op, DropReason::Validation).await?);
                    }
                    Err(e) => return Err(e.into()),
                }
            }
        }
        let registration = ScreenshotRegisterRequest {
            screenshot_id: shot.screenshot_id.clone(),
            block_start: shot.block_start.clone(),
            taken_at: shot.taken_at.clone(),
            blurred: shot.blurred,
        };
        client.register_screenshot(&registration).await?;
        self.remove_shot_files(shot).await;
        self.deps.outbox.ack(&op.id, &[]).await?;
        Ok(Settled::quietly(TickResult::Progress))
    }

    /// The full picture and its thumbnail, or `None` when one is gone. Any other read error is
    /// retried later.
    async fn read_shot(&self, shot: &ShotOp) -> io::Result<Option<(Vec<u8>, Vec<u8>)>> {
        let read = async |path| match self.deps.fs.read(path).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        };
        let Some(full) = read(&shot.full_path).await? else {
            return Ok(None);
        };
        Ok(read(&shot.thumb_path).await?.map(|thumb| (full, thumb)))
    }

    /// Best effort: a file that can't be removed now is only a leftover, the server has its copy.
    async fn remove_shot_files(&self, shot: &ShotOp) {
        let fs = &*self.deps.fs;
        let _ = join(remove_with_retry(fs, &shot.full_path), remove_with_retry(fs, &shot.thumb_path)).await;
    }
}

/// Worth retrying later: the server or the path to it is having trouble.
fn is_transient(status: u16) -> bool {
    status >= 500 || status == 408 || status == 429 || status < 400
}

fn drop_reason(code: &str) -> DropReason {
    match code {
        "overlap" => DropReason::Overlap,
        "screenshot_limit" => DropReason::ScreenshotLimit,
        "screenshots_disabled" => DropReason::ScreenshotsDisabled,
        _ => DropReason::Validation,
    }
}
