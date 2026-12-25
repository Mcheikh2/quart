//! The durable local queue of everything the server hasn't confirmed yet: entry changes,
//! activity blocks and screenshots.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::api::{BlockUpload, EntryUpsert};
use crate::fs::{FileSystem, rename_with_retry, tmp_path, write_atomic};
use crate::ids::{id_key, new_id};
use crate::task::{LocalFuture, Serial};
use crate::time::{Ms, iso, parse_iso};

const VERSION: i64 = 1;
const OWNER: &str = "userId";
/// How many accepted entry ids are remembered (the most recent ones). The device's running entry
/// is always among its latest: each new entry closes the running one.
pub const MAX_ACCEPTED_ENTRIES: usize = 500;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum OpPayload {
    Entry { entry_id: String, body: EntryUpsert },
    Blocks { blocks: Vec<BlockUpload> },
    Screenshot(ShotOp),
}

/// A screenshot waiting to be sent, and its encoded files in `pending-shots/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShotOp {
    pub screenshot_id: String,
    pub block_start: String,
    pub taken_at: String,
    pub blurred: bool,
    pub full_path: PathBuf,
    pub thumb_path: PathBuf,
}

/// One queued change, as stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutboxOp {
    pub id: String,
    /// Failed attempts so far; sets the backoff.
    pub attempts: u32,
    /// The instant (ISO) before which the op isn't sent.
    pub next_attempt_at: String,
    #[serde(flatten)]
    pub payload: OpPayload,
}

impl OutboxOp {
    /// A new op, due at once.
    pub fn new(payload: OpPayload) -> Self {
        Self::with_id(new_id(), payload)
    }

    pub fn with_id(id: impl Into<String>, payload: OpPayload) -> Self {
        Self { id: id.into(), attempts: 0, next_attempt_at: Self::due_now(), payload }
    }

    pub fn entry(entry_id: impl Into<String>, body: EntryUpsert) -> Self {
        Self::new(OpPayload::Entry { entry_id: entry_id.into(), body })
    }

    pub fn blocks(blocks: Vec<BlockUpload>) -> Self {
        Self::new(OpPayload::Blocks { blocks })
    }

    pub fn screenshot(shot: ShotOp) -> Self {
        Self::new(OpPayload::Screenshot(shot))
    }

    /// The `next_attempt_at` of an op due at once.
    pub fn due_now() -> String {
        iso(0)
    }

    /// The instant before which the op isn't sent.
    pub fn due_at(&self) -> Ms {
        parse_iso(&self.next_attempt_at).unwrap_or(0)
    }

    fn is_well_formed(&self) -> bool {
        !self.id.is_empty() && parse_iso(&self.next_attempt_at).is_some()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum OutboxError {
    #[error("Outbox: duplicate op id {0}")]
    Duplicate(String),
    #[error("Outbox: malformed op")]
    Malformed,
    #[error("Outbox: closed")]
    Closed,
    #[error("Outbox: {0}")]
    Io(#[from] io::Error),
}

/// The queue in an outbox file, read without opening it as the outbox.
#[derive(Debug, Clone)]
pub struct OutboxFile {
    pub ops: Vec<OutboxOp>,
    pub accepted_entry_ids: Vec<String>,
    /// The id of the person whose changes these are, when the file says it.
    pub owner: Option<String>,
    /// Every field of the file, such as the server it was set aside for.
    pub raw: Map<String, Value>,
}

#[derive(Default, Clone)]
struct State {
    ops: Rc<Vec<OutboxOp>>,
    /// Lower-case ids of the entries the server has accepted, oldest first.
    accepted: Rc<Vec<String>>,
    accepted_set: Rc<HashSet<String>>,
}

impl State {
    fn new(ops: Vec<OutboxOp>, accepted: Vec<String>) -> Self {
        let accepted_set = accepted.iter().cloned().collect();
        Self { ops: Rc::new(ops), accepted: Rc::new(accepted), accepted_set: Rc::new(accepted_set) }
    }
}

/// First in, first out. Each change is on the disk before its future ends, atomically
/// ([`write_atomic`]). Changes are applied one at a time, in the order of the calls (not of the
/// awaits); `head`, `list` and `size` show the last written state.
///
/// It also remembers which entries the server has accepted ([`Outbox::is_entry_accepted`]), so the
/// sync engine never applies the new-entry backfill window to a stop or an update of one of them.
///
/// A change begins when it is asked for and runs to its end even if its future is dropped, so it
/// needs a tokio `LocalSet`.
pub struct Outbox {
    file: PathBuf,
    fs: Rc<dyn FileSystem>,
    state: RefCell<State>,
    owner: RefCell<Option<String>>,
    changes: Serial,
    closed: Cell<bool>,
    corrupt_backup: Option<PathBuf>,
}

type Change = Box<dyn FnOnce(&[OutboxOp]) -> Result<Option<Vec<OutboxOp>>, OutboxError>>;
pub type OutboxResult = Result<(), OutboxError>;

impl Outbox {
    /// Loads the queue. A missing file is an empty queue; a leftover temporary file (a crash while
    /// writing) is removed. A file that isn't an outbox is moved aside as
    /// `<name>.corrupt-<timestamp>.json`, never deleted, and an empty queue starts. Any other read
    /// error (locked, no access) is returned and the file is left alone. `now` names the backup.
    pub async fn open(file: impl Into<PathBuf>, fs: Rc<dyn FileSystem>, now: Ms) -> io::Result<Rc<Self>> {
        let file = file.into();
        let _ = fs.remove(&tmp_path(&file)).await;
        let (state, owner, corrupt_backup) = match fs.read(&file).await {
            Err(e) if e.kind() == io::ErrorKind::NotFound => (State::default(), None, None),
            Err(e) => return Err(e),
            Ok(bytes) => match parse(&bytes) {
                Some(f) => (State::new(f.ops, f.accepted_entry_ids), f.owner, None),
                None => {
                    let backup = corrupt_path(&file, now);
                    rename_with_retry(&*fs, &file, &backup).await?;
                    (State::default(), None, Some(backup))
                }
            },
        };
        Ok(Rc::new(Self {
            file,
            fs,
            state: RefCell::new(state),
            owner: RefCell::new(owner),
            changes: Serial::default(),
            closed: Cell::new(false),
            corrupt_backup,
        }))
    }

    /// Set when the file on disk couldn't be read as an outbox: where it was moved to.
    pub fn corrupt_backup(&self) -> Option<&Path> {
        self.corrupt_backup.as_deref()
    }

    /// The id of the person whose changes these are, as far as the file or [`Outbox::set_owner`] said.
    pub fn owner(&self) -> Option<String> {
        self.owner.borrow().clone()
    }

    /// Written in the file with the next change: a queue that says whose it is can't be taken for
    /// another person's, whatever became of the other files.
    pub fn set_owner(&self, user_id: &str) {
        self.owner.replace(Some(user_id.to_owned()));
    }

    /// Appends an op. Refuses a malformed op or a duplicate id, so the file always loads again.
    pub fn enqueue(self: &Rc<Self>, op: OutboxOp) -> LocalFuture<OutboxResult> {
        self.commit(
            Box::new(move |ops| {
                if ops.iter().any(|o| o.id == op.id) {
                    return Err(OutboxError::Duplicate(op.id));
                }
                let mut next = ops.to_vec();
                next.push(op);
                Ok(Some(next))
            }),
            Vec::new(),
        )
    }

    pub fn head(&self) -> Option<OutboxOp> {
        self.state.borrow().ops.first().cloned()
    }

    /// Every queued op, oldest first: a snapshot that later changes don't touch.
    pub fn list(&self) -> Rc<Vec<OutboxOp>> {
        self.state.borrow().ops.clone()
    }

    pub fn size(&self) -> usize {
        self.state.borrow().ops.len()
    }

    /// Removes the op (an unknown id is fine) and records `accepted_entry_ids`, the entries the
    /// server answered as stored, in the same write.
    pub fn ack(self: &Rc<Self>, id: &str, accepted_entry_ids: &[String]) -> LocalFuture<OutboxResult> {
        let id = id.to_owned();
        self.commit(
            Box::new(move |ops| {
                let left: Vec<_> = ops.iter().filter(|o| o.id != id).cloned().collect();
                Ok((left.len() != ops.len()).then_some(left))
            }),
            accepted_entry_ids.to_vec(),
        )
    }

    /// The server has accepted this entry, as recorded by `ack` or `edit`.
    pub fn is_entry_accepted(&self, entry_id: &str) -> bool {
        self.state.borrow().accepted_set.contains(&id_key(entry_id))
    }

    /// Every entry id recorded as accepted (lower case, oldest first).
    pub fn accepted_entry_ids(&self) -> Rc<Vec<String>> {
        self.state.borrow().accepted.clone()
    }

    /// Counts one more failed attempt and holds the op until `next_attempt_at`.
    pub fn reschedule(self: &Rc<Self>, id: &str, next_attempt_at: Ms) -> LocalFuture<OutboxResult> {
        let id = id.to_owned();
        self.commit(
            Box::new(move |ops| {
                let mut next = ops.to_vec();
                let Some(op) = next.iter_mut().find(|o| o.id == id) else {
                    return Ok(None);
                };
                op.attempts += 1;
                op.next_attempt_at = iso(next_attempt_at);
                Ok(Some(next))
            }),
            Vec::new(),
        )
    }

    /// Rewrites the whole queue in one atomic write, with `accepted_entry_ids` recorded in it.
    pub fn edit(
        self: &Rc<Self>,
        change: impl FnOnce(&[OutboxOp]) -> Vec<OutboxOp> + 'static,
        accepted_entry_ids: &[String],
    ) -> LocalFuture<OutboxResult> {
        self.commit(Box::new(move |ops| Ok(Some(change(ops)))), accepted_entry_ids.to_vec())
    }

    /// Lets the changes already asked for finish, then refuses every later one. For a queue whose
    /// file is about to be set aside or replaced: nothing writes it again.
    pub fn close(self: &Rc<Self>) -> LocalFuture {
        let this = self.clone();
        self.changes.run(async move { this.closed.set(true) })
    }

    fn commit(self: &Rc<Self>, change: Change, accepted: Vec<String>) -> LocalFuture<OutboxResult> {
        let this = self.clone();
        self.changes.run(async move { this.write_change(change, accepted).await })
    }

    /// Memory follows the disk only once the write is done.
    async fn write_change(&self, change: Change, accepted: Vec<String>) -> OutboxResult {
        if self.closed.get() {
            return Err(OutboxError::Closed);
        }
        let current = self.state.borrow().clone();
        let changed = change(&current.ops)?;
        if changed.is_none() && accepted.is_empty() {
            return Ok(());
        }
        let ops = changed.unwrap_or_else(|| current.ops.to_vec());
        check(&ops)?;
        let accepted = remember(&current.accepted, &accepted);
        let text = outbox_file_text(&ops, &accepted, self.owner().as_deref(), Map::new());
        write_atomic(&*self.fs, &self.file, text.as_bytes()).await?;
        self.state.replace(State::new(ops, accepted));
        Ok(())
    }
}

fn check(ops: &[OutboxOp]) -> Result<(), OutboxError> {
    let mut seen = HashSet::new();
    for op in ops {
        if !op.is_well_formed() {
            return Err(OutboxError::Malformed);
        }
        if !seen.insert(op.id.as_str()) {
            return Err(OutboxError::Duplicate(op.id.clone()));
        }
    }
    Ok(())
}

/// The text of an outbox file holding the `ops` of `owner` (a queue set aside has `extra` fields
/// too), readable by [`read_outbox_file`] and [`Outbox::open`].
pub fn outbox_file_text(
    ops: &[OutboxOp],
    accepted_entry_ids: &[String],
    owner: Option<&str>,
    extra: Map<String, Value>,
) -> String {
    let mut file = extra;
    if let Some(owner) = owner {
        file.insert(OWNER.into(), owner.into());
    }
    file.insert("version".into(), VERSION.into());
    file.insert("ops".into(), serde_json::json!(ops));
    file.insert("acceptedEntryIds".into(), serde_json::json!(accepted_entry_ids));
    Value::Object(file).to_string()
}

/// The queue in an outbox file (a set-aside one, for instance): `None` when the file is missing or
/// isn't an outbox. Other read errors are returned.
pub async fn read_outbox_file(fs: &dyn FileSystem, file: &Path) -> io::Result<Option<OutboxFile>> {
    match fs.read(file).await {
        Ok(bytes) => Ok(parse(&bytes)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// A file without `acceptedEntryIds` (written before it existed) has none.
fn parse(bytes: &[u8]) -> Option<OutboxFile> {
    let raw: Map<String, Value> = serde_json::from_slice(bytes).ok()?;
    if raw.get("version") != Some(&Value::from(VERSION)) {
        return None;
    }
    let ops: Vec<OutboxOp> = serde_json::from_value(raw.get("ops")?.clone()).ok()?;
    check(&ops).ok()?;
    let accepted: Vec<String> = match raw.get("acceptedEntryIds") {
        None | Some(Value::Null) => Vec::new(),
        Some(ids) => serde_json::from_value(ids.clone()).ok()?,
    };
    let owner = raw.get(OWNER).and_then(Value::as_str).map(str::to_owned);
    Some(OutboxFile { ops, accepted_entry_ids: remember(&[], &accepted), owner, raw })
}

/// Adds the ids as the most recent (lower case, each once), keeping the latest ones.
fn remember(list: &[String], ids: &[String]) -> Vec<String> {
    if ids.is_empty() {
        return list.to_vec();
    }
    let mut fresh = HashSet::new();
    let added: Vec<String> = ids.iter().map(|id| id_key(id)).filter(|id| fresh.insert(id.clone())).collect();
    let mut next: Vec<String> = list.iter().filter(|id| !fresh.contains(*id)).cloned().collect();
    next.extend(added);
    next.split_off(next.len().saturating_sub(MAX_ACCEPTED_ENTRIES))
}

fn corrupt_path(file: &Path, now: Ms) -> PathBuf {
    let stem = file.file_stem().unwrap_or_default().to_string_lossy();
    file.with_file_name(format!("{stem}.corrupt-{}.json", iso(now).replace([':', '.'], "-")))
}
