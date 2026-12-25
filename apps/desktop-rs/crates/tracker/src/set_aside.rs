//! Several people on one computer: a queue is never sent under another person's key. It waits in
//! `outbox.prev-<their id>-<time>.json`, with the server it was queued for, until they sign in here
//! again.

use std::collections::HashSet;
use std::io;
use std::rc::Rc;

use quart_core::api::BLOCK_SECONDS;
use quart_core::fs::{remove_with_retry, write_atomic};
use quart_core::ids::id_key;
use quart_core::outbox::{OutboxOp, outbox_file_text, read_outbox_file};
use quart_core::ports::PortError;
use quart_core::server_url::parse_server_url;
use quart_core::time::iso;
use quart_tracking::ActivityAccumulator;
use serde_json::Map;

use crate::Tracker;
use crate::notices::Notice;
use crate::session::{OUTBOX_FILE, Session, TIMER_FILE};

/// In the name of a queue set aside when nobody is known to have made its changes.
const UNKNOWN: &str = "unknown";

/// The start of the name of a queue set aside for that person.
fn set_aside_prefix(user_id: &str) -> String {
    let safe = |c: char| if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') { c } else { '_' };
    format!("outbox.prev-{}-", user_id.chars().map(safe).collect::<String>())
}

/// `front`, each op once and due at once again, then `current`.
fn in_front(front: Vec<OutboxOp>, current: &[OutboxOp]) -> Vec<OutboxOp> {
    let mut seen: HashSet<String> = current.iter().map(|op| op.id.clone()).collect();
    let mut ops: Vec<OutboxOp> = front
        .into_iter()
        .filter(|op| seen.insert(op.id.clone()))
        .map(|op| OutboxOp { next_attempt_at: OutboxOp::due_now(), ..op })
        .collect();
    ops.extend_from_slice(current);
    ops
}

impl Tracker {
    /// Another person signs in than the one the queue belongs to (`None` when no file says who):
    /// it is set aside, never deleted, and everything starts fresh.
    pub(crate) async fn switch_person(self: &Rc<Self>, previous: Option<&str>) -> Result<(), PortError> {
        let old = self.session().ok_or("the session is closed")?;
        old.stop_listening();
        // A reconcile of the previous person's timer still in flight must not write timer.json (the
        // next person's now), nor the outbox file once it is set aside.
        old.timer.detach();
        old.outbox.close().await;
        if let Err(e) = self.move_queue_away(&old, previous).await {
            // Failed half-way (a full disk, a locked file): nothing is lost, the queue is still on
            // the disk (in outbox.json, set aside, or both: restoring skips an op it already has).
            // The tracker must not stay on the closed outbox and the detached timer, or nobody could
            // sign in any more: the session is opened again from the disk, and this sign-in fails.
            self.session.take();
            let session = self.open_session().await?;
            self.was_running.set(session.timer.state().is_running());
            return Err(e.into());
        }
        self.reset_tracking();
        // The previous person's last project, stop, screenshots and language are theirs, not the next's
        // (a language picked on the sign-in screen, by nobody yet, is kept for this sign-in).
        {
            let mut cache = self.cache.borrow_mut();
            cache.user_id = None;
            cache.last_selection = None;
            cache.last_stop = None;
            cache.last_shots = None;
            if cache.locale_for.take().is_some() {
                cache.locale = None;
            }
        }
        self.session.take();
        self.open_session().await?;
        self.was_running.set(false);
        if previous.is_none() {
            // Nobody's sign-in brings these back: whoever they are from checks their hours.
            self.add_notice(Notice::OutboxCorrupt);
        }
        Ok(())
    }

    async fn move_queue_away(&self, old: &Session, previous: Option<&str>) -> io::Result<()> {
        let fs = &*self.deps.fs;
        let file = self.data_path(OUTBOX_FILE);
        if old.outbox.size() > 0 {
            let stamp = iso(self.now()).replace([':', '.'], "-");
            let aside = self.data_path(&format!("{}{stamp}.json", set_aside_prefix(previous.unwrap_or(UNKNOWN))));
            let mut extra = Map::new();
            extra.insert("serverUrl".into(), self.deps.server.url().into());
            let text = outbox_file_text(&old.outbox.list(), &old.outbox.accepted_entry_ids(), previous, extra);
            // Written whole before the outbox goes: a crash leaves both, never neither.
            write_atomic(fs, &aside, text.as_bytes()).await?;
            remove_with_retry(fs, &file).await?;
            self.log(&format!("Signed in as another person: the previous queue was moved to {}", aside.display()));
        } else {
            fs.remove(&file).await?;
        }
        fs.remove(&self.data_path(TIMER_FILE)).await
    }

    /// Nothing counted, captured or fetched for the previous person stays.
    fn reset_tracking(self: &Rc<Self>) {
        self.stop_sensing();
        self.counting.acc.replace(ActivityAccumulator::new(BLOCK_SECONDS));
        self.counting.segments.take();
        self.counting.entry.take();
        self.prompt.take();
        self.drop_held(|_| true);
        self.shots.forget_plan_and_server_list();
        self.blocks.forget();
        self.sensing.recent_input.take();
        self.company.active_block.set(None);
        self.totals.forget();
        self.reach.last_sync_at.set(None);
        self.notices.clear();
        self.account.read_only.set(false);
    }

    /// The person signs in again on this computer: the queues set aside for them go back in front
    /// of their outbox, oldest first, in one write (an op already there, after a crash between that
    /// write and the clean-up, isn't added twice), and their files go. Only queues made for this
    /// server come back; one that can't be read now stays for the next sign-in.
    pub(crate) async fn restore_set_aside(self: &Rc<Self>, user_id: &str) -> Result<(), PortError> {
        let Some(session) = self.session() else { return Ok(()) };
        let fs = &*self.deps.fs;
        let prefix = id_key(&set_aside_prefix(user_id));
        let (mut ops, mut accepted, mut restored) = (Vec::new(), Vec::new(), Vec::new());
        for name in self.set_aside_files().await {
            if !id_key(&name).starts_with(&prefix) {
                continue;
            }
            let path = self.data_path(&name);
            let queue = match read_outbox_file(fs, &path).await {
                Ok(Some(queue)) => queue,
                Ok(None) => continue,
                Err(e) => {
                    self.log(&format!(
                        "A queue set aside for this person can't be read now; it is kept: {}: {e}",
                        path.display()
                    ));
                    continue;
                }
            };
            if let Some(server) = queue.raw.get("serverUrl").and_then(|url| url.as_str()) {
                let here = self.deps.server.url();
                if parse_server_url(server) != Some(parse_server_url(&here).unwrap_or(here)) {
                    self.log(&format!("A queue set aside for another server is kept: {}", path.display()));
                    continue;
                }
            }
            ops.extend(queue.ops);
            accepted.extend(queue.accepted_entry_ids);
            restored.push(path);
        }
        if restored.is_empty() {
            return Ok(());
        }
        session.outbox.edit(move |current| in_front(ops, current), &accepted).await?;
        for path in restored {
            if let Err(e) = remove_with_retry(fs, &path).await {
                self.log(&format!("Could not remove a restored queue: {e}"));
            }
        }
        Ok(())
    }

    /// The queues set aside for people who signed out here before another person signed in.
    pub(crate) async fn set_aside_files(&self) -> Vec<String> {
        let mut names = self.deps.fs.list(&self.deps.data_dir).await.unwrap_or_default();
        names.retain(|name| name.starts_with("outbox.prev-") && name.ends_with(".json"));
        names.sort();
        names
    }
}

#[cfg(test)]
mod tests {
    use quart_core::api::{EntrySource, EntryUpsert};

    use super::*;

    fn op(id: &str) -> OutboxOp {
        let body = EntryUpsert {
            project_id: "p".into(),
            task_id: None,
            started_at: iso(0),
            ended_at: None,
            source: EntrySource::Desktop,
        };
        OutboxOp { id: id.into(), attempts: 3, next_attempt_at: iso(9_000), ..OutboxOp::entry("e", body) }
    }

    #[test]
    fn the_name_of_a_set_aside_queue_holds_nothing_a_file_name_may_not() {
        assert_eq!(set_aside_prefix("aaaa-1"), "outbox.prev-aaaa-1-");
        assert_eq!(set_aside_prefix("../a b"), "outbox.prev-___a_b-");
    }

    #[test]
    fn restored_changes_come_first_once_each_and_are_due_at_once() {
        let ops = in_front(vec![op("a"), op("b"), op("a"), op("c")], &[op("c"), op("d")]);
        assert_eq!(ops.iter().map(|o| o.id.as_str()).collect::<Vec<_>>(), ["a", "b", "c", "d"]);
        assert_eq!((ops[0].next_attempt_at.clone(), ops[0].attempts), (iso(0), 3));
        assert_eq!(ops[2].next_attempt_at, iso(9_000));
    }
}
