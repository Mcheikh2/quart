//! What every test of the tracker shares, ported from the top of `apps/desktop/test/tracker.test.ts`:
//! a tracker on a clock the test moves, real files in a temporary folder, and fakes of the server,
//! the browser and the computer.

// Each test file is a crate of its own and uses a part of this.
#![allow(dead_code, unused_imports)]

mod browser;
mod computer;
mod disk;
mod server;

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::future::Future;
use std::io;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Once;
use std::time::Duration;

pub use browser::{FakeBrowser, grant};
pub use computer::{
    EncodeCall, FakeCapturer, FakeEncoder, FakeHook, FakeImages, FakePermissions, FakeSampler, SampleCall, display,
};
pub use disk::{Disk, disk_full};
use quart_core::api::{BlockUpload, EntryDto, EntryUpsert, Platform};
use quart_core::bridge::{AppView, BridgeErrorCode, BridgeFailure, BridgeResult, NoticeKind};
use quart_core::fs::RealFs;
use quart_core::i18n::Locale;
use quart_core::outbox::{OpPayload, OutboxOp, read_outbox_file};
use quart_core::ports::{AppSample, Capture, EncodedShot, FetchedImage, InputKind, PortError, PowerEvent};
use quart_core::server_url::ServerSetting;
use quart_core::task::LocalFuture;
pub use quart_core::testing::yield_all;
use quart_core::testing::{FakeApi, FakePower, FakeTime, Mock, run};
use quart_core::time::{MINUTE_MS, Ms, SECOND_MS, parse_iso};
use quart_core::timer_state::Running;
use quart_tracker::{Tracker, TrackerDeps};
pub use server::{
    FakeTokens, Server, api_error, ended, entry, give, give_once, noa, offline, refuse, refuse_once, sara, sara_with, stored,
    summary_of,
};

pub const U1: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub const U2: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
pub const P1: &str = "44444444-4444-4444-8444-444444444444";
pub const P2: &str = "55555555-5555-4555-8555-555555555555";
pub const K1: &str = "66666666-6666-4666-8666-666666666666";
pub const S1: &str = "77777777-7777-4777-8777-777777777777";
pub const E9: &str = "99999999-9999-4999-8999-999999999999";
pub const DAY: &str = "2026-11-09";
pub const SEC: Ms = SECOND_MS;
pub const MIN: Ms = MINUTE_MS;

pub const SARA: &str = "sara@demo.quart";
pub const NOA: &str = "noa@demo.quart";
pub const DEFAULT_SERVER: &str = "http://localhost:3000";

/// How long a test waits for something that takes real time (a file, another task) before it fails.
const PATIENCE: Duration = Duration::from_secs(10);
/// A whole test that takes longer waits for something that never comes.
const LONGEST_TEST: Duration = Duration::from_secs(180);

/// An instant of `DAY`: `at("09:05:00")`.
pub fn at(hms: &str) -> Ms {
    parse_iso(&iso(hms)).expect("an instant")
}

pub fn iso(hms: &str) -> String {
    format!("{DAY}T{hms}.000Z")
}

/// A log line a test expects.
#[derive(Debug, Clone, Copy)]
pub enum Line {
    Starting(&'static str),
    Holding(&'static str),
}

impl Line {
    fn is(self, line: &str) -> bool {
        match self {
            Self::Starting(text) => line.starts_with(text),
            Self::Holding(text) => line.contains(text),
        }
    }
}

/// What the fakes give out and no log may show: grants, device keys, signed links, window titles.
const SECRETS: [&str; 5] = [browser::GRANT_MARK, server::KEY_MARK, server::STORE, "notes.md", "secret.md"];

thread_local! {
    static PANICS: Cell<usize> = const { Cell::new(0) };
}

/// A task nobody waits for can panic unseen: count them, and the test fails at its end.
fn count_panics() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let print = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let _ = PANICS.try_with(|n| n.set(n.get() + 1));
            print(info);
        }));
    });
    PANICS.set(0);
}

/// Runs a test on the engine's kind of runtime, with a fresh computer, server and folder. At its end
/// the trackers settle, and anything logged that the test didn't expect fails it.
pub fn scenario(test: impl AsyncFnOnce(Rc<Harness>)) {
    count_panics();
    // Outlives the runtime, so that no file is still open when the folder goes.
    let dir = tempfile::Builder::new().prefix("quart-tracker-").tempdir().expect("a temporary folder");
    run(async {
        let h = Harness::new(dir.path().to_owned());
        let whole = Box::pin(async {
            test(h.clone()).await;
            h.finish().await;
        });
        tokio::time::timeout(LONGEST_TEST, whole).await.expect("the test ends");
    });
}

/// Waits, in real time, until `done`: for work in flight that `settle` would wait for too long, such
/// as a request the test holds back.
pub async fn wait_for(what: &str, done: impl Fn() -> bool) {
    let waited = tokio::time::timeout(PATIENCE, async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    });
    assert!(waited.await.is_ok(), "waited too long for {what}");
}

/// The result of `work`, which must not be stuck.
pub async fn soon<T>(what: &str, work: impl Future<Output = T>) -> T {
    match tokio::time::timeout(PATIENCE, work).await {
        Ok(value) => value,
        Err(_) => panic!("{what} is stuck"),
    }
}

pub struct Harness {
    pub dir: PathBuf,
    pub time: FakeTime,
    /// The server's answers, one script per call.
    pub api: Rc<FakeApi>,
    /// What the server holds, and what it was sent.
    pub server: Server,
    pub hook: Rc<FakeHook>,
    pub power: FakePower,
    pub tokens: Rc<FakeTokens>,
    pub browser: Rc<FakeBrowser>,
    pub sampler: Rc<FakeSampler>,
    pub sample_calls: Rc<RefCell<Vec<SampleCall>>>,
    pub capturer: Rc<FakeCapturer>,
    pub capture_calls: Rc<RefCell<Vec<Ms>>>,
    pub encoder: Rc<FakeEncoder>,
    pub encode_calls: Rc<RefCell<Vec<EncodeCall>>>,
    pub images: Rc<FakeImages>,
    /// The addresses opened in the person's browser.
    pub opened: Rc<RefCell<Vec<String>>>,
    pub disk: Rc<Disk>,
    pub logs: Rc<RefCell<Vec<String>>>,
    allowed_logs: RefCell<Vec<Line>>,
    ids: Rc<Cell<u32>>,
    trackers: RefCell<Vec<Rc<Tracker>>>,
}

impl Harness {
    fn new(dir: PathBuf) -> Rc<Self> {
        let time = FakeTime::new(at("09:00:00"));
        let tokens = Rc::new(FakeTokens::default());
        let (api, server) = server::start(&time, &tokens);
        let sample_calls: Rc<RefCell<Vec<SampleCall>>> = Rc::default();
        let capture_calls: Rc<RefCell<Vec<Ms>>> = Rc::default();
        let encode_calls: Rc<RefCell<Vec<EncodeCall>>> = Rc::default();
        let sampler = {
            let (time, calls) = (time.clone(), sample_calls.clone());
            FakeSampler(Mock::new(move |include_title| {
                calls.borrow_mut().push(SampleCall { at: time.now(), include_title });
                Some(AppSample { app: "Code".into(), title: include_title.then(|| "notes.md".into()) })
            }))
        };
        let capturer = {
            let (time, calls) = (time.clone(), capture_calls.clone());
            FakeCapturer(Mock::new(move |()| {
                calls.borrow_mut().push(time.now());
                let (info, image) = display("1", 0);
                Ok(Capture { images: HashMap::from([(info.id.clone(), image)]), displays: vec![info] })
            }))
        };
        let encoder = {
            let (time, calls) = (time.clone(), encode_calls.clone());
            FakeEncoder(Mock::new(move |blur| {
                calls.borrow_mut().push(EncodeCall { at: time.now(), blur });
                Ok(EncodedShot { full: b"full-webp".into(), thumb: b"thumb-webp".into(), width: 1920, height: 1080 })
            }))
        };
        Rc::new(Self {
            dir,
            time,
            api,
            server,
            hook: Rc::default(),
            power: FakePower::default(),
            tokens,
            browser: Rc::new(FakeBrowser::new(SARA)),
            sampler: Rc::new(sampler),
            sample_calls,
            capturer: Rc::new(capturer),
            capture_calls,
            encoder: Rc::new(encoder),
            encode_calls,
            images: Rc::new(FakeImages(Mock::new(|_| Err::<FetchedImage, PortError>("no image here".into())))),
            opened: Rc::default(),
            disk: Rc::default(),
            logs: Rc::default(),
            allowed_logs: RefCell::default(),
            ids: Rc::default(),
            trackers: RefCell::default(),
        })
    }

    pub fn deps(&self) -> TrackerDeps {
        let (ids, opened, logs) = (self.ids.clone(), self.opened.clone(), self.logs.clone());
        TrackerDeps {
            data_dir: self.dir.clone(),
            fs: self.disk.clone(),
            clock: Rc::new(self.time.clone()),
            scheduler: Rc::new(self.time.clone()),
            rand: Rc::new(|| 0.5),
            new_id: Rc::new(move || {
                ids.set(ids.get() + 1);
                format!("00000000-0000-4000-8000-{:012}", ids.get())
            }),
            power: Rc::new(self.power.clone()),
            client: self.api.clone(),
            tokens: self.tokens.clone(),
            sign_in: self.browser.clone(),
            input: self.hook.clone(),
            sampler: self.sampler.clone(),
            capturer: self.capturer.clone(),
            encoder: self.encoder.clone(),
            images: self.images.clone(),
            platform: Platform::Windows,
            device_name: "PC-SARA".into(),
            system_locale: Locale::En,
            permissions: None,
            open_url: Rc::new(move |url| {
                opened.borrow_mut().push(url.to_owned());
                Ok(())
            }),
            server: Rc::new(ServerSetting::new(DEFAULT_SERVER)),
            custom_server: true,
            seller_contact: "contact@quart.app".into(),
            log: Rc::new(move |line| logs.borrow_mut().push(line.to_owned())),
        }
    }

    /// A tracker not started yet. The clock waits for it at each step from now on.
    pub fn tracker(&self, deps: TrackerDeps) -> Rc<Tracker> {
        let tr = Tracker::new(deps);
        self.trackers.borrow_mut().push(tr.clone());
        let watched = Rc::downgrade(&tr);
        self.time.set_settle(move || {
            let tr = watched.upgrade();
            Box::pin(async move {
                if let Some(tr) = tr {
                    settle(&tr).await;
                }
            })
        });
        tr
    }

    /// A started tracker, signed in as Sara.
    pub async fn boot(&self) -> Rc<Tracker> {
        self.boot_with(self.deps()).await
    }

    /// The same, with other dependencies.
    pub async fn boot_with(&self, deps: TrackerDeps) -> Rc<Tracker> {
        let tr = self.start_with(deps).await;
        assert_eq!(self.sign_in_as(&tr, SARA).await, Ok(()));
        self.settle().await;
        tr
    }

    /// A started tracker, with nobody signed in unless a device key was saved.
    pub async fn start(&self) -> Rc<Tracker> {
        self.start_with(self.deps()).await
    }

    pub async fn start_with(&self, deps: TrackerDeps) -> Rc<Tracker> {
        let tr = self.tracker(deps);
        tr.start().await.expect("the tracker starts");
        self.settle().await;
        tr
    }

    /// Signs in through the fake browser, where `email` approves this computer.
    pub fn sign_in_as(&self, tr: &Rc<Tracker>, email: &str) -> LocalFuture<BridgeResult> {
        self.browser.person.replace(email.to_owned());
        tr.sign_in()
    }

    /// The background work in flight is over.
    pub async fn settle(&self) {
        self.time.settle().await;
    }

    /// An active person: one keystroke each second for `ms`.
    pub async fn work(&self, ms: Ms) {
        assert!(ms >= 0 && ms % SEC == 0, "whole seconds, forwards");
        for _ in 0..ms / SEC {
            self.time.advance(SEC).await;
            self.press_key();
        }
        self.settle().await;
    }

    pub fn press_key(&self) {
        self.hook.fire(InputKind::Keyboard, self.time.now());
    }

    /// Advances the clock to an instant of `DAY` (no input).
    pub async fn until(&self, hms: &str) {
        let ms = at(hms) - self.time.now();
        assert!(ms >= 0, "{hms} is past");
        self.time.advance(ms).await;
    }

    /// Works until an instant of `DAY`.
    pub async fn work_until(&self, hms: &str) {
        self.work(at(hms) - self.time.now()).await;
    }

    /// The machine suspends and wakes at once: the tracker checks everything against the server.
    pub fn suspend_and_resume(&self) {
        self.power.send(PowerEvent::Suspend);
        self.power.send(PowerEvent::Resume);
    }

    /* ---------- what the server got ---------- */

    /// Every entry change sent, refused ones included (the work day is the server's, and empty here).
    pub fn upserts(&self) -> Vec<EntryDto> {
        self.api
            .upsert_entry
            .calls()
            .into_iter()
            .map(|(id, body)| EntryDto { work_day: String::new(), ..stored(&id, &body) })
            .collect()
    }

    /// The ends sent for one entry, in order.
    pub fn ends_sent(&self, entry_id: &str) -> Vec<Option<String>> {
        self.upserts().into_iter().filter(|u| u.id == entry_id).map(|u| u.ended_at).collect()
    }

    /// Every block sent, in order.
    pub fn sent_blocks(&self) -> Vec<BlockUpload> {
        self.server.block_calls.borrow().iter().flat_map(|c| c.blocks.clone()).collect()
    }

    /// The last uploaded version of each slot, in the order the slots first came.
    pub fn last_blocks(&self) -> Vec<BlockUpload> {
        let mut last: Vec<BlockUpload> = Vec::new();
        for block in self.sent_blocks() {
            match last.iter_mut().find(|b| b.block_start == block.block_start) {
                Some(known) => *known = block,
                None => last.push(block),
            }
        }
        last
    }

    /// The last uploaded version of the slot starting at `hms`.
    pub fn last_block(&self, hms: &str) -> Option<BlockUpload> {
        self.last_blocks().into_iter().find(|b| b.block_start == iso(hms))
    }

    /// When the slot starting at `hms` was first uploaded.
    pub fn first_upload_at(&self, hms: &str) -> Option<Ms> {
        let start = iso(hms);
        self.server.block_calls.borrow().iter().find(|c| c.blocks.iter().any(|b| b.block_start == start)).map(|c| c.at)
    }

    /* ---------- what is on the disk ---------- */

    /// Everything waiting in outbox.json (nothing when there is no such file).
    pub async fn queued(&self) -> Vec<OutboxOp> {
        let path = self.dir.join("outbox.json");
        let read = || async { read_outbox_file(&RealFs, &path).await };
        match patiently(read).await.expect("a readable outbox.json") {
            Some(file) => file.ops,
            None => {
                assert!(!path.exists(), "outbox.json isn't an outbox");
                Vec::new()
            }
        }
    }

    /// Entry changes still waiting in outbox.json.
    pub async fn queued_entries(&self) -> Vec<(String, EntryUpsert)> {
        let entries = self.queued().await.into_iter().filter_map(|op| match op.payload {
            OpPayload::Entry { entry_id, body } => Some((entry_id, body)),
            _ => None,
        });
        entries.collect()
    }

    pub async fn read_text(&self, name: &str) -> String {
        let path = self.dir.join(name);
        patiently(|| async { std::fs::read_to_string(&path) }).await.unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    pub async fn read_json(&self, name: &str) -> serde_json::Value {
        serde_json::from_str(&self.read_text(name).await).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    pub fn write_text(&self, name: &str, text: &str) {
        std::fs::write(self.dir.join(name), text).expect("a file written");
    }

    pub fn write_json(&self, name: &str, value: &serde_json::Value) {
        self.write_text(name, &value.to_string());
    }

    /// The names in the data folder that start with `prefix`, sorted.
    pub fn files_starting(&self, prefix: &str) -> Vec<String> {
        names_in(&self.dir).into_iter().filter(|n| n.starts_with(prefix)).collect()
    }

    /// The names in pending-shots, which must exist, sorted.
    pub fn shot_files(&self) -> Vec<String> {
        names_in(&self.dir.join("pending-shots"))
    }

    /// Every file of the data folder, as text.
    pub fn written_text(&self) -> String {
        let read =
            |n: String| std::fs::read(self.dir.join(n)).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
        names_in(&self.dir).into_iter().map(read).collect::<Vec<_>>().join("\n")
    }

    /* ---------- the log ---------- */

    /// The log lines this test expects from now on; any other fails it.
    pub fn allow_logs(&self, lines: &[Line]) {
        self.allowed_logs.replace(lines.to_vec());
    }

    async fn finish(&self) {
        let trackers = self.trackers.borrow().clone();
        for tr in trackers {
            settle(&tr).await;
            tr.dispose();
        }
        assert_eq!(PANICS.get(), 0, "a background task panicked");
        let logs = self.logs.borrow();
        let allowed = self.allowed_logs.borrow();
        // Anything the tracker logged that the test didn't expect is a bug.
        let unexpected: Vec<&String> = logs.iter().filter(|line| !allowed.iter().any(|a| a.is(line))).collect();
        assert!(unexpected.is_empty(), "unexpected log lines: {unexpected:#?}");
        let leaking: Vec<&String> = logs.iter().filter(|line| SECRETS.iter().any(|s| line.contains(s))).collect();
        assert!(leaking.is_empty(), "secrets in the log: {leaking:#?}");
    }
}

/// The tracker's own `settled`, then a look at what that left to do: a test never depends on how
/// many turns the engine takes.
async fn settle(tr: &Rc<Tracker>) {
    for _ in 0..2 {
        tr.settled().await;
        yield_all().await;
    }
    tr.settled().await;
}

/// Windows refuses for a moment to read a file that is being replaced.
async fn patiently<T, F: Future<Output = io::Result<T>>>(read: impl Fn() -> F) -> io::Result<T> {
    for _ in 0..100 {
        match read().await {
            Err(e) if e.kind() != io::ErrorKind::NotFound => tokio::time::sleep(Duration::from_millis(10)).await,
            done => return done,
        }
    }
    read().await
}

fn names_in(dir: &std::path::Path) -> Vec<String> {
    let entries = std::fs::read_dir(dir).unwrap_or_else(|e| panic!("{}: {e}", dir.display()));
    let mut names: Vec<String> = entries.map(|e| e.expect("a folder entry").file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

/* ---------- reading the view ---------- */

/// The running timer; the test fails when none runs.
pub fn running(tr: &Rc<Tracker>) -> Running {
    tr.view().timer.running().cloned().expect("a running timer")
}

pub fn running_id(tr: &Rc<Tracker>) -> String {
    running(tr).entry_id
}

pub fn is_running(tr: &Rc<Tracker>) -> bool {
    tr.view().timer.is_running()
}

/// Since when the idle question asks, when it is open.
pub fn idle_since(tr: &Rc<Tracker>) -> Option<String> {
    tr.view().idle_prompt.map(|p| p.idle_since)
}

pub fn notice_kinds(tr: &Rc<Tracker>) -> Vec<NoticeKind> {
    tr.view().notices.iter().map(|n| n.kind).collect()
}

pub fn notice_texts(tr: &Rc<Tracker>) -> Vec<(NoticeKind, String)> {
    tr.view().notices.into_iter().map(|n| (n.kind, n.text)).collect()
}

/// The person's name, while signed in.
pub fn user_name(view: &AppView) -> Option<&str> {
    view.user.as_ref().map(|u| u.name.as_str())
}

/// A command refused with this code and this text.
pub fn failure<T>(code: BridgeErrorCode, error: &str) -> Result<T, BridgeFailure> {
    Err(BridgeFailure { error: error.into(), code })
}

/// The code of a refused command.
pub fn code(result: BridgeResult) -> BridgeErrorCode {
    result.expect_err("a refusal").code
}
