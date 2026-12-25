//! A sync engine on a disk in memory, a clock the test moves and a scripted server.
#![allow(dead_code, reason = "each test file uses a part of it")]

use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;

use quart_core::api::*;
use quart_core::errors::ClientError;
use quart_core::events::{SyncEvent, TickResult};
use quart_core::outbox::{OpPayload, Outbox, OutboxOp};
use quart_core::ports::QuartApi;
use quart_core::testing::{FakeApi, FakeTime, MemFs};
use quart_core::time::{Ms, iso, parse_iso};
use quart_sync::{EngineDeps, SyncEngine};

pub const E1: &str = "11111111-1111-4111-8111-111111111111";
pub const E2: &str = "22222222-2222-4222-8222-222222222222";
pub const E3: &str = "33333333-3333-4333-8333-333333333333";
pub const P1: &str = "44444444-4444-4444-8444-444444444444";
pub const DIR: &str = "data";

pub fn at(hhmm: &str) -> String {
    format!("2026-11-08T{hhmm}:00.000Z")
}

pub fn ms(text: &str) -> Ms {
    parse_iso(text).unwrap()
}

/// The running entry of 09:00.
pub fn upsert() -> EntryUpsert {
    EntryUpsert { project_id: P1.into(), task_id: None, started_at: at("09:00"), ended_at: None, source: EntrySource::Desktop }
}

pub fn from(start: &str) -> EntryUpsert {
    EntryUpsert { started_at: at(start), ..upsert() }
}

pub fn until(end: &str) -> EntryUpsert {
    EntryUpsert { ended_at: Some(at(end)), ..upsert() }
}

/// `body` as the server stores it.
pub fn dto(id: &str, body: EntryUpsert) -> EntryDto {
    let EntryUpsert { project_id, task_id, started_at, ended_at, source } = body;
    EntryDto { id: id.into(), project_id, task_id, started_at, ended_at, source, work_day: "2026-11-08".into() }
}

pub fn block_from(entry_id: &str, block_start: String) -> BlockUpload {
    BlockUpload {
        entry_id: entry_id.into(),
        block_start,
        tracked_seconds: 600,
        active_seconds: 300,
        keyboard_seconds: 100,
        mouse_seconds: 250,
        idle_seconds: 0,
        apps: vec![AppUsageUpload { kind: UsageKind::App, name: "Code".into(), title: None, seconds: 600 }],
    }
}

pub fn block(entry_id: &str, hhmm: &str) -> BlockUpload {
    block_from(entry_id, at(hhmm))
}

pub fn entry_op(id: &str, entry_id: &str, body: EntryUpsert) -> OutboxOp {
    OutboxOp::with_id(id, OpPayload::Entry { entry_id: entry_id.into(), body })
}

pub fn blocks_op(id: &str, blocks: Vec<BlockUpload>) -> OutboxOp {
    OutboxOp::with_id(id, OpPayload::Blocks { blocks })
}

/// The server of a good day: it stores everything, knows no other entry and runs no timer.
pub fn server() -> Rc<FakeApi> {
    let api = FakeApi::default();
    api.upsert_entry.answer(|(id, body)| Ok(dto(&id, body)));
    api.get_entry.answer(|_| Err(ClientError::api(404, "not_found")));
    api.running.answer(|()| Ok(RunningEntryResponse { entry: None }));
    api.upload_blocks.answer(|blocks: Vec<BlockUpload>| {
        Ok(BlocksUploadResponse { accepted: i64::try_from(blocks.len()).unwrap(), rejected: Vec::new() })
    });
    let link = |name| SignedUpload {
        url: format!("https://store.test/{name}"),
        headers: [("content-type".to_owned(), "image/webp".to_owned())].into(),
    };
    api.request_screenshot_upload
        .answer(move |_| Ok(ScreenshotUploadResponse { upload: link("full"), thumb_upload: link("thumb") }));
    api.put_object.answer(|_| Ok(()));
    api.register_screenshot.answer(|r| {
        Ok(ScreenshotDto {
            id: r.screenshot_id,
            block_start: r.block_start,
            taken_at: r.taken_at,
            blurred: r.blurred,
            thumb_url: "https://store.test/thumb?signed".into(),
            deletable: false,
        })
    });
    Rc::new(api)
}

pub struct Rig {
    pub fs: Rc<MemFs>,
    pub time: FakeTime,
    pub outbox: Rc<Outbox>,
    pub engine: Rc<SyncEngine>,
    events: Rc<RefCell<Vec<SyncEvent>>>,
}

impl Rig {
    /// At 10:00, on an empty disk.
    pub async fn new(client: Rc<dyn QuartApi>) -> Self {
        Self::open(MemFs::new(), FakeTime::new(ms(&at("10:00"))), client).await
    }

    /// As a launch of the app would, with what the disk holds.
    pub async fn open(fs: Rc<MemFs>, time: FakeTime, client: Rc<dyn QuartApi>) -> Self {
        let outbox = reopen(&fs).await;
        let events = Rc::<RefCell<Vec<SyncEvent>>>::default();
        let heard = events.clone();
        let engine = SyncEngine::new(EngineDeps {
            outbox: outbox.clone(),
            client,
            clock: Rc::new(time.clone()),
            fs: fs.clone(),
            on_event: Rc::new(move |e| heard.borrow_mut().push(e)),
        });
        Self { fs, time, outbox, engine, events }
    }

    pub async fn enqueue(&self, op: OutboxOp) {
        self.outbox.enqueue(op).await.unwrap();
    }

    pub async fn tick(&self) -> TickResult {
        self.engine.tick().await.unwrap()
    }

    pub fn events(&self) -> Vec<SyncEvent> {
        self.events.borrow().clone()
    }

    pub fn head(&self) -> OutboxOp {
        self.outbox.head().expect("an op")
    }

    /// Moves the clock to the head op's next attempt.
    pub fn wait_for_retry(&self) {
        self.time.set(self.head().due_at());
    }

    pub fn ids(&self) -> Vec<String> {
        self.outbox.list().iter().map(|o| o.id.clone()).collect()
    }

    /// The entry and the start of each block of the queued op at `index`.
    pub fn blocks(&self, index: usize) -> Vec<(String, String)> {
        match &self.outbox.list()[index].payload {
            OpPayload::Blocks { blocks } => blocks.iter().map(|b| (b.entry_id.clone(), b.block_start.clone())).collect(),
            other => panic!("not blocks: {other:?}"),
        }
    }
}

pub fn pair(entry_id: &str, hhmm: &str) -> (String, String) {
    (entry_id.to_owned(), at(hhmm))
}

pub fn outbox_file() -> PathBuf {
    PathBuf::from(DIR).join("outbox.json")
}

pub async fn reopen(fs: &Rc<MemFs>) -> Rc<Outbox> {
    Outbox::open(outbox_file(), fs.clone(), 0).await.unwrap()
}

/// `minutes` before `now`.
pub fn minutes_before(now: Ms, minutes: Ms) -> String {
    iso(now - minutes * 60_000)
}
