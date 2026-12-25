//! Deleting one of the person's screenshots. The server cuts its whole 10-minute slot out of their
//! time; the timer and the queue then follow what the server did.

use std::cell::RefCell;
use std::rc::Rc;

use quart_core::api::{BLOCK_MS, EntryDto, ScreenshotDeleteResponse};
use quart_core::bridge::{BridgeErrorCode, BridgeFailure, BridgeResult};
use quart_core::errors::ClientError;
use quart_core::events::SyncEvent;
use quart_core::ids::same_id;
use quart_core::outbox::{OpPayload, OutboxOp};
use quart_core::ports::PortError;
use quart_core::time::{Ms, parse_iso};
use quart_tracking::TimerError;

use crate::Tracker;
use crate::session::Session;

/// What a deletion changes in the queue: the slot's items go, and the blocks after it move to the
/// entry that goes on from there.
struct QueueChange {
    slot: Option<Ms>,
    /// The entry the timer ran, and the new one its tail goes on under.
    moved: Option<(String, String)>,
}

impl QueueChange {
    fn in_slot(&self, block_start: &str) -> bool {
        self.slot.is_some() && parse_iso(block_start) == self.slot
    }

    /// The entry a block is now of, when it moved.
    fn new_entry(&self, entry_id: &str) -> Option<&str> {
        self.moved.as_ref().filter(|(old, _)| same_id(old, entry_id)).map(|(_, new)| new.as_str())
    }

    fn touches(&self, op: &OutboxOp) -> bool {
        match &op.payload {
            OpPayload::Screenshot(shot) => self.in_slot(&shot.block_start),
            OpPayload::Blocks { blocks } => {
                blocks.iter().any(|b| self.in_slot(&b.block_start) || self.new_entry(&b.entry_id).is_some())
            }
            OpPayload::Entry { .. } => false,
        }
    }

    /// The op as it is now, or `None` when nothing of it is left.
    fn apply(&self, mut op: OutboxOp) -> Option<OutboxOp> {
        match &mut op.payload {
            OpPayload::Screenshot(shot) if self.in_slot(&shot.block_start) => return None,
            OpPayload::Blocks { blocks } => {
                blocks.retain(|b| !self.in_slot(&b.block_start));
                let tail = self.slot.map(|slot| slot + BLOCK_MS);
                for block in blocks.iter_mut() {
                    let after = tail.is_some_and(|tail| parse_iso(&block.block_start).is_some_and(|at| at >= tail));
                    if let Some(new) = self.new_entry(&block.entry_id).filter(|_| after) {
                        block.entry_id = new.to_owned();
                    }
                }
                if blocks.is_empty() {
                    return None;
                }
            }
            _ => {}
        }
        Some(op)
    }
}

impl Tracker {
    /// Online only. The outbox is drained first, so nothing queued still refers to the entries the
    /// deletion changes; the answer's running entry (a new id after a split, or a trimmed start)
    /// becomes the timer's.
    pub(crate) async fn do_delete_screenshot(self: Rc<Self>, id: String) -> BridgeResult {
        let generic = || Err(self.failure("auth.generic", BridgeErrorCode::Generic));
        let Some(session) = self.session().filter(|_| self.account.signed_in.get()) else {
            return generic();
        };
        let epoch = self.account.epoch.get();
        // The session may end during each wait: nothing more is done for it then.
        let ended = || epoch != self.account.epoch.get();
        session.engine.wake();
        self.pump_sync().await;
        if ended() {
            return generic();
        }
        if session.outbox.size() > 0 {
            return Err(if self.reach.online.get() {
                self.failure("desktop.error.deleteSyncPending", BridgeErrorCode::SyncPending)
            } else {
                self.failure("desktop.error.deleteOffline", BridgeErrorCode::Offline)
            });
        }
        let slot = self.slot_of(&id).await;
        if ended() {
            return generic();
        }
        // Held from now on: a block of the slot flushed while the request runs must not be sent.
        let provisional = slot.filter(|slot| self.blocks.deleted_slots.borrow_mut().insert(*slot));
        let answer = match self.net.delete_screenshot(&id).await {
            Ok(answer) => answer,
            Err(e) => {
                if let Some(slot) = provisional {
                    self.blocks.deleted_slots.borrow_mut().remove(&slot);
                }
                return Err(self.delete_failure(&e, epoch));
            }
        };
        // The next session learns the deletion from the server itself.
        if ended() {
            return generic();
        }
        if let Err(e) = self.apply_deletion(&session, &answer, slot).await {
            self.log(&format!("Could not apply a screenshot deletion: {e}"));
        }
        self.shots.listed.borrow_mut().retain(|shot| !same_id(&shot.id, &id));
        self.bg(self.clone().refresh_summary());
        self.emit_view();
        Ok(())
    }

    /// The start of a screenshot's 10 minutes, asked from the server when the list here is too old.
    async fn slot_of(&self, id: &str) -> Option<Ms> {
        let mut shot = self.shots.find(id);
        if shot.is_none()
            && let Some(day) = self.totals.work_day()
        {
            let epoch = self.account.epoch.get();
            // On an error the DELETE decides; without the slot nothing local is cleaned beyond the timer.
            if let Ok(list) = self.net.list_screenshots(&day).await {
                if epoch != self.account.epoch.get() {
                    return None;
                }
                self.shots.listed.replace(list);
                shot = self.shots.find(id);
            }
        }
        shot.and_then(|shot| parse_iso(&shot.block_start))
    }

    async fn apply_deletion(
        self: &Rc<Self>,
        session: &Session,
        answer: &ScreenshotDeleteResponse,
        slot: Option<Ms>,
    ) -> Result<(), PortError> {
        if let Some(slot) = slot {
            self.drop_held(|held| held.block == slot);
        }
        let mut moved = None;
        if let Some(running) = session.timer.state().running() {
            let adopted = self.follow_deletion(session, &running.entry_id, answer, slot).await?;
            moved = adopted.filter(|new| !same_id(new, &running.entry_id)).map(|new| (running.entry_id.clone(), new));
        }
        // Anything queued since the drain follows the change.
        let change = QueueChange { slot, moved };
        if !session.outbox.list().iter().any(|op| change.touches(op)) {
            return Ok(());
        }
        let removed = Rc::new(RefCell::new(Vec::new()));
        let files = removed.clone();
        let edit = move |ops: &[OutboxOp]| {
            let mut kept = Vec::with_capacity(ops.len());
            for op in ops {
                match (change.apply(op.clone()), &op.payload) {
                    (Some(op), _) => kept.push(op),
                    (None, OpPayload::Screenshot(shot)) => {
                        files.borrow_mut().extend([shot.full_path.clone(), shot.thumb_path.clone()]);
                    }
                    (None, _) => {}
                }
            }
            kept
        };
        session.outbox.edit(edit, &[]).await?;
        self.remove_files(removed.take()).await;
        Ok(())
    }

    /// The timer follows the server: its entry was stopped, trimmed, or split in two with the tail
    /// under a new id. Gives the id of the entry the server runs now, when the timer was told.
    async fn follow_deletion(
        &self,
        session: &Session,
        running_here: &str,
        answer: &ScreenshotDeleteResponse,
        slot: Option<Ms>,
    ) -> Result<Option<String>, PortError> {
        let Some(running_there) = answer.running_entry_id.as_deref() else {
            session.timer.reconcile().await?;
            return Ok(None);
        };
        let changed = |id: &str| answer.entries.iter().find(|e| same_id(&e.id, id)).cloned();
        let entry = match changed(running_there) {
            Some(entry) => Some(entry),
            None if same_id(running_there, running_here) => return Ok(None),
            None => self.net.running().await?.entry,
        };
        // The cut entry as stored now: its tail starts 10 minutes after it ends.
        let stale_entry = changed(running_here);
        self.adopt(session, running_here, entry.clone(), stale_entry).await?;
        let Some(entry) = entry else { return Ok(None) };
        let state = session.timer.state();
        let took_it = state.running().is_some_and(|now| same_id(&now.entry_id, &entry.id));
        if took_it && !same_id(&entry.id, running_here) {
            let from = slot.map(|slot| slot + BLOCK_MS).or_else(|| parse_iso(&entry.started_at));
            self.counting.relabel_from(running_here, &entry.id, from.unwrap_or(Ms::MAX));
        }
        Ok(Some(entry.id))
    }

    async fn adopt(
        &self,
        session: &Session,
        stale_entry_id: &str,
        entry: Option<EntryDto>,
        stale_entry: Option<EntryDto>,
    ) -> Result<(), TimerError> {
        let stale_entry_id = stale_entry_id.to_owned();
        session.timer.on_sync_event(&SyncEvent::RunningAdopted { stale_entry_id, entry, stale_entry }).await
    }

    fn delete_failure(self: &Rc<Self>, e: &ClientError, epoch: u64) -> BridgeFailure {
        let generic = || self.failure("auth.generic", BridgeErrorCode::Generic);
        // An answer to the previous session acts on nothing.
        if epoch != self.account.epoch.get() {
            return generic();
        }
        if e.is_network() {
            return self.failure("desktop.error.deleteOffline", BridgeErrorCode::Offline);
        }
        match (e.status(), e.code()) {
            (Some(401), _) => {
                self.bg_try(self.clone().on_signed_out_by_server(epoch));
                self.failure("desktop.notice.signedOut.body", BridgeErrorCode::Generic)
            }
            (_, Some("screenshot_block_open")) => self.failure("desktop.error.deleteBlockOpen", BridgeErrorCode::BlockOpen),
            (_, Some("screenshot_locked")) => self.failure("desktop.error.deleteLocked", BridgeErrorCode::Locked),
            (Some(404), _) => {
                // Maybe this device's own earlier DELETE whose answer was lost.
                self.bg_try(self.clone().adopt_server_running(epoch));
                self.failure("desktop.error.deleteNotFound", BridgeErrorCode::NotFound)
            }
            _ => {
                self.log(&format!("Screenshot deletion failed: {e}"));
                generic()
            }
        }
    }

    async fn adopt_server_running(self: Rc<Self>, epoch: u64) -> Result<(), PortError> {
        let Some(session) = self.session() else { return Ok(()) };
        let Some(running) = session.timer.state().running().cloned() else {
            return Ok(());
        };
        let entry = self.net.running().await?.entry;
        if epoch != self.account.epoch.get() {
            return Ok(());
        }
        if entry.is_none() {
            session.timer.reconcile().await?;
            return Ok(());
        }
        // The earlier DELETE cut the running entry: its stored end tells its tail from another
        // machine's timer.
        let stale_entry = self.net.get_entry(&running.entry_id).await.ok();
        if epoch != self.account.epoch.get() {
            return Ok(());
        }
        self.adopt(&session, &running.entry_id, entry, stale_entry).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use quart_core::api::BlockUpload;
    use quart_core::outbox::ShotOp;
    use quart_core::time::iso;

    use super::*;

    fn block(entry: &str, start: Ms) -> BlockUpload {
        BlockUpload {
            entry_id: entry.into(),
            block_start: iso(start),
            tracked_seconds: 60,
            active_seconds: 0,
            keyboard_seconds: 0,
            mouse_seconds: 0,
            idle_seconds: 0,
            apps: Vec::new(),
        }
    }

    fn shot(start: Ms) -> OutboxOp {
        OutboxOp::screenshot(ShotOp {
            screenshot_id: "s".into(),
            block_start: iso(start),
            taken_at: iso(start),
            blurred: false,
            full_path: "a.webp".into(),
            thumb_path: "b.webp".into(),
        })
    }

    #[test]
    fn a_deletion_takes_the_slot_out_of_the_queue_and_moves_what_follows() {
        let change = QueueChange { slot: Some(BLOCK_MS), moved: Some(("old".into(), "new".into())) };
        assert!(change.touches(&shot(BLOCK_MS)) && !change.touches(&shot(0)));
        assert_eq!(change.apply(shot(BLOCK_MS)), None);
        let kept = shot(0);
        assert_eq!(change.apply(kept.clone()), Some(kept));

        let blocks = vec![block("OLD", 0), block("OLD", BLOCK_MS), block("OLD", 2 * BLOCK_MS), block("other", 3 * BLOCK_MS)];
        let left = change.apply(OutboxOp::blocks(blocks)).unwrap();
        let expected = vec![block("OLD", 0), block("new", 2 * BLOCK_MS), block("other", 3 * BLOCK_MS)];
        assert_eq!(left.payload, OpPayload::Blocks { blocks: expected });
        assert_eq!(change.apply(OutboxOp::blocks(vec![block("other", BLOCK_MS)])), None);
    }

    #[test]
    fn without_a_known_slot_nothing_queued_changes() {
        let change = QueueChange { slot: None, moved: None };
        let op = OutboxOp::blocks(vec![block("old", 0)]);
        assert!(!change.touches(&op) && !change.touches(&shot(0)));
        assert_eq!(change.apply(op.clone()), Some(op));
    }
}
