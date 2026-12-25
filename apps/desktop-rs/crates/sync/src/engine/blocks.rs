//! What becomes of the blocks of an upload that the server rejected:
//!
//! - `block_outside_entry`: if the running entry is the old entry's own split tail
//!   ([`is_split_tail`]: a screenshot deletion cut it), blocks it meets are re-sent under its id,
//!   first in the queue and in order, and so are the later queued blocks of the same old entry that
//!   it meets. Any other running entry (another machine's, the extension's) never takes them: the
//!   last upload of a slot wins, so it would overwrite that device's own activity. The others are
//!   dropped, and so is every later queued block of the old entry that starts at or after its
//!   stored end.
//! - `not_found`: if an op creating the entry is still queued, the block moves right behind it;
//!   otherwise it is dropped.
//! - `validation` (starts in the future: the device clock is ahead): retried with backoff while its
//!   start is less than [`FUTURE_BLOCK_RETRY_MS`] from now, either side; otherwise dropped.
//! - `company_read_only` (the company became read-only or suspended before the block's slot ended;
//!   the slots before were stored): dropped, counted as `validation`, like any other code. The
//!   server never takes that time, so retrying would only loop.

use std::collections::{HashMap, HashSet};
use std::mem;

use quart_core::api::{BLOCK_MS, BlockRejectionCode, BlockUpload, EntryDto, is_split_tail};
use quart_core::events::{DropReason, SyncEvent, TickResult};
use quart_core::ids::{id_key, same_id};
use quart_core::outbox::{OpPayload, OutboxOp};
use quart_core::time::{MINUTE_MS, Ms, iso, parse_iso};

use super::backoff_ms;

/// Bounded on both sides: a start far ahead of the device's own clock (flushed while the clock was
/// wrong) would otherwise stall all sync for as long as the clock was off, and a clock further off
/// breaks its entries as well.
const FUTURE_BLOCK_RETRY_MS: Ms = 30 * MINUTE_MS;

/// An entry that `block_outside_entry` blocks were sent under.
pub(super) struct StaleEntry {
    pub sent_id: String,
    /// As the server stores it now: where it ends, and what its split tail would be.
    pub stored: Option<EntryDto>,
}

pub(super) struct BlockVerdicts {
    op_id: String,
    attempts: u32,
    now: Ms,
    running: Option<EntryDto>,
    stale: Vec<StaleEntry>,
    /// Stays at the head, in the op's order.
    resend: Vec<BlockUpload>,
    retry_later: bool,
    /// `not_found` blocks, by the key of their entry's id.
    waiting: Vec<(String, Vec<BlockUpload>)>,
    /// Keys of the old entries whose rejected blocks were dropped.
    lost: HashSet<String>,
    /// In the order the reasons came up.
    dropped: Vec<(DropReason, usize)>,
}

impl BlockVerdicts {
    /// For the upload `op`, sent at `now`.
    pub fn new(op: &OutboxOp, now: Ms, running: Option<EntryDto>, stale: Vec<StaleEntry>) -> Self {
        Self {
            op_id: op.id.clone(),
            attempts: op.attempts,
            now,
            running,
            stale,
            resend: Vec::new(),
            retry_later: false,
            waiting: Vec::new(),
            lost: HashSet::new(),
            dropped: Vec::new(),
        }
    }

    /// Decides for each rejected block of the op; the others were stored.
    pub fn judge(&mut self, blocks: &[BlockUpload], rejected: &[(usize, BlockRejectionCode)]) {
        let codes: HashMap<usize, BlockRejectionCode> = rejected.iter().copied().collect();
        for (index, block) in blocks.iter().enumerate() {
            match codes.get(&index) {
                None => {}
                Some(BlockRejectionCode::BlockOutsideEntry) => match self.repoint(block) {
                    Some(moved) => self.resend.push(moved),
                    None => {
                        self.count(DropReason::BlockOutsideEntry, 1);
                        self.lost.insert(id_key(&block.entry_id));
                    }
                },
                Some(BlockRejectionCode::Validation) if self.is_near_now(block) => {
                    self.resend.push(block.clone());
                    self.retry_later = true;
                }
                Some(BlockRejectionCode::NotFound) => self.wait_for_entry(block),
                Some(_) => self.count(DropReason::Validation, 1),
            }
        }
    }

    /// The queue with these decisions applied.
    pub fn rewrite(&mut self, ops: &[OutboxOp]) -> Vec<OutboxOp> {
        let mut out = Vec::with_capacity(ops.len());
        for op in ops {
            if op.id == self.op_id {
                out.extend(self.resend_op());
                continue;
            }
            match &op.payload {
                OpPayload::Blocks { blocks } if !self.stale.is_empty() => {
                    let blocks: Vec<_> = blocks.iter().filter_map(|b| self.fix_later(b)).collect();
                    if !blocks.is_empty() {
                        out.push(OutboxOp { payload: OpPayload::Blocks { blocks }, ..op.clone() });
                    }
                }
                OpPayload::Entry { entry_id, .. } => {
                    out.push(op.clone());
                    if let Some(at) = self.waiting.iter().position(|(key, _)| same_id(key, entry_id)) {
                        out.push(OutboxOp::blocks(self.waiting.remove(at).1));
                    }
                }
                _ => out.push(op.clone()),
            }
        }
        for (_, blocks) in mem::take(&mut self.waiting) {
            self.count(DropReason::NotFound, blocks.len());
        }
        out
    }

    pub fn result(&self) -> TickResult {
        if self.retry_later { TickResult::Backoff } else { TickResult::Progress }
    }

    pub fn events(&self) -> Vec<SyncEvent> {
        let dropped = self.dropped.iter().map(|&(reason, count)| SyncEvent::Dropped { reason, count });
        let adopted = self.stale.iter().map(|s| SyncEvent::RunningAdopted {
            stale_entry_id: s.sent_id.clone(),
            entry: self.running.clone(),
            stale_entry: s.stored.clone(),
        });
        dropped.chain(adopted).collect()
    }

    fn count(&mut self, reason: DropReason, more: usize) {
        match self.dropped.iter_mut().find(|(r, _)| *r == reason) {
            Some((_, count)) => *count += more,
            None => self.dropped.push((reason, more)),
        }
    }

    /// What is left of the op, under its own id: due at once, or held back like a failed attempt.
    fn resend_op(&mut self) -> Option<OutboxOp> {
        let blocks = mem::take(&mut self.resend);
        if blocks.is_empty() {
            return None;
        }
        let mut op = OutboxOp::with_id(self.op_id.clone(), OpPayload::Blocks { blocks });
        if self.retry_later {
            op.attempts = self.attempts + 1;
            op.next_attempt_at = iso(self.now + backoff_ms(self.attempts));
        }
        Some(op)
    }

    fn stale_entry(&self, id: &str) -> Option<&StaleEntry> {
        self.stale.iter().find(|s| same_id(&s.sent_id, id))
    }

    /// The block under the running entry's id, when that entry is its own entry's tail and meets it.
    fn repoint(&self, block: &BlockUpload) -> Option<BlockUpload> {
        let running = self.running.as_ref()?;
        let stored = self.stale_entry(&block.entry_id)?.stored.as_ref()?;
        (is_split_tail(running, stored) && meets(block, running, self.now))
            .then(|| BlockUpload { entry_id: running.id.clone(), ..block.clone() })
    }

    /// A later queued block: as it is, moved to the running entry, or `None` when it would only be
    /// refused.
    fn fix_later(&mut self, block: &BlockUpload) -> Option<BlockUpload> {
        let Some(stale) = self.stale_entry(&block.entry_id) else {
            return Some(block.clone());
        };
        if let Some(moved) = self.repoint(block) {
            return Some(moved);
        }
        let end = stale.stored.as_ref().and_then(|e| parse_iso(e.ended_at.as_deref()?));
        let is_past = matches!((parse_iso(&block.block_start), end), (Some(start), Some(end)) if start >= end);
        if is_past && self.lost.contains(&id_key(&block.entry_id)) {
            self.count(DropReason::BlockOutsideEntry, 1);
            return None;
        }
        Some(block.clone())
    }

    fn is_near_now(&self, block: &BlockUpload) -> bool {
        parse_iso(&block.block_start).is_some_and(|start| (self.now - start).abs() < FUTURE_BLOCK_RETRY_MS)
    }

    fn wait_for_entry(&mut self, block: &BlockUpload) {
        match self.waiting.iter_mut().find(|(key, _)| same_id(key, &block.entry_id)) {
            Some((_, blocks)) => blocks.push(block.clone()),
            None => self.waiting.push((id_key(&block.entry_id), vec![block.clone()])),
        }
    }
}

/// The server's rule: the block starts before the entry's end (now, while it runs) and ends after
/// its start.
fn meets(block: &BlockUpload, entry: &EntryDto, now: Ms) -> bool {
    let end = match &entry.ended_at {
        None => Some(now),
        Some(end) => parse_iso(end),
    };
    match (parse_iso(&block.block_start), parse_iso(&entry.started_at), end) {
        (Some(start), Some(entry_start), Some(end)) => start < end && start + BLOCK_MS > entry_start,
        _ => false,
    }
}
