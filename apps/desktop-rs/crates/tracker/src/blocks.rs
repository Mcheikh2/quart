//! The 10-minute activity blocks: when each may leave, and under which entry.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use quart_core::api::{AppUsageUpload, BLOCK_MS, BlockUpload, MAX_BLOCKS_PER_UPLOAD};
use quart_core::outbox::OutboxOp;
use quart_core::task::{LocalFuture, Serial};
use quart_core::time::{Ms, iso, parse_iso};

use crate::Tracker;

#[derive(Default)]
pub(crate) struct Blocks {
    /// Queueing what can go, one run at a time.
    pub settling: Serial,
    /// Slots whose screenshot the person deleted: their time is gone, their block is never sent.
    pub deleted_slots: RefCell<HashSet<Ms>>,
    /// The last queued version of each open block, so an identical one isn't queued twice.
    last_sent: RefCell<HashMap<String, BlockUpload>>,
}

impl Blocks {
    pub fn is_deleted(&self, slot: Ms) -> bool {
        self.deleted_slots.borrow().contains(&slot)
    }

    pub fn forget(&self) {
        self.deleted_slots.borrow_mut().clear();
        self.last_sent.borrow_mut().clear();
    }

    /// Whether this version of the block still has to be queued. `complete`: it is the last one.
    fn is_news(&self, block: &BlockUpload, complete: bool) -> bool {
        let mut last_sent = self.last_sent.borrow_mut();
        let news = last_sent.get(&block.block_start) != Some(block);
        if complete {
            last_sent.remove(&block.block_start);
        } else {
            last_sent.insert(block.block_start.clone(), block.clone());
        }
        news
    }
}

fn without_titles(block: BlockUpload) -> BlockUpload {
    let apps = block.apps.into_iter().map(|app| AppUsageUpload { title: None, ..app }).collect();
    BlockUpload { apps, ..block }
}

impl Tracker {
    /// Releases held screenshots and queues the blocks that can go. With `snapshot` and nothing
    /// counting, the open block is queued as it stands too.
    pub(crate) fn settle_blocks(self: &Rc<Self>, snapshot: bool) -> LocalFuture {
        let this = self.clone();
        self.blocks.settling.run(async move {
            if this.disposed.get() {
                return;
            }
            this.release_held().await;
            let snapshot = snapshot && !this.counting.is_on() && this.prompt().is_none();
            this.flush_blocks(this.now(), snapshot).await;
        })
    }

    /// No idle decision, pending or still possible, can take time before `end` out of the tracked time.
    fn decided_before(&self, end: Ms) -> bool {
        !self.prompt().is_some_and(|p| p.idle_since < end) && !self.sensing.may_be_idle_before(end)
    }

    async fn flush_blocks(self: &Rc<Self>, now: Ms, snapshot: bool) {
        let Some(session) = self.session() else { return };
        let ready = self.blocks_to_send(now, snapshot);
        self.prune(now);
        let mut fresh: Vec<BlockUpload> =
            ready.into_iter().filter(|(block, complete)| self.blocks.is_news(block, *complete)).map(|(block, _)| block).collect();
        if fresh.is_empty() {
            return;
        }
        while !fresh.is_empty() {
            let rest = fresh.split_off(fresh.len().min(MAX_BLOCKS_PER_UPLOAD));
            let chunk = std::mem::replace(&mut fresh, rest);
            let starts: Vec<String> = chunk.iter().map(|block| block.block_start.clone()).collect();
            if let Err(e) = session.outbox.enqueue(OutboxOp::blocks(chunk)).await {
                self.log(&format!("Could not queue activity blocks: {e}"));
                self.blocks.last_sent.borrow_mut().retain(|start, _| !starts.contains(start));
            }
        }
        self.bg(self.pump_sync());
    }

    /// The blocks that can go now, oldest first, and whether each is complete.
    fn blocks_to_send(&self, now: Ms, snapshot: bool) -> Vec<(BlockUpload, bool)> {
        let mut ready = Vec::new();
        // Titles already held in an open block never leave once the company turned them off.
        let titles = self.company.include_title();
        let open = self.counting.acc.borrow().open_block_starts();
        for start in open {
            let end = start + BLOCK_MS;
            let complete = end <= now;
            let entry_id = self.counting.entry_of_block(start);
            let deleted = self.blocks.is_deleted(start);
            let goes = if complete { self.decided_before(end) } else { snapshot && entry_id.is_some() && !deleted };
            if !goes {
                continue;
            }
            let until = if complete { end } else { now };
            let block = self.counting.acc.borrow_mut().flush(start, entry_id.as_deref().unwrap_or(""), until);
            if entry_id.is_none() {
                self.log(&format!("No entry for the block at {}; it was not sent", iso(start)));
            } else if let Some(block) = block.filter(|_| !deleted) {
                ready.push((if titles { block } else { without_titles(block) }, complete));
            }
        }
        ready
    }

    fn prune(&self, now: Ms) {
        let oldest_open = self.counting.acc.borrow().open_block_starts().first().copied().unwrap_or(Ms::MAX);
        self.counting.forget_before(oldest_open.min(now - BLOCK_MS));
        self.blocks.deleted_slots.borrow_mut().retain(|slot| *slot >= oldest_open || slot + BLOCK_MS > now);
        self.blocks.last_sent.borrow_mut().retain(|start, _| parse_iso(start).is_some_and(|start| start >= oldest_open));
    }
}

#[cfg(test)]
mod tests {
    use quart_core::api::UsageKind;

    use super::*;

    fn block(tracked: i64) -> BlockUpload {
        BlockUpload {
            entry_id: "e".into(),
            block_start: iso(0),
            tracked_seconds: tracked,
            active_seconds: 0,
            keyboard_seconds: 0,
            mouse_seconds: 0,
            idle_seconds: 0,
            apps: vec![AppUsageUpload { kind: UsageKind::App, name: "Code".into(), title: Some("notes.md".into()), seconds: 5 }],
        }
    }

    #[test]
    fn an_identical_snapshot_is_not_queued_twice() {
        let blocks = Blocks::default();
        assert!(blocks.is_news(&block(60), false));
        assert!(!blocks.is_news(&block(60), false));
        assert!(blocks.is_news(&block(90), false));
        // The complete one is the last: nothing is remembered of it.
        assert!(!blocks.is_news(&block(90), true));
        assert!(blocks.is_news(&block(90), true));
    }

    #[test]
    fn a_block_without_titles_keeps_its_apps() {
        let apps = without_titles(block(60)).apps;
        assert_eq!(apps, [AppUsageUpload { kind: UsageKind::App, name: "Code".into(), title: None, seconds: 5 }]);
    }
}
