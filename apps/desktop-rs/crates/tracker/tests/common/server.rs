//! The server: what it holds, what it was sent, and its usual answers.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::io;
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::api::{
    BlockUpload, BlocksUploadResponse, CompanyStatus, DeviceLoginResponse, EntryDto, EntrySource, EntryUpsert, MeCompany,
    MeMembership, MeResponse, MeUser, OwnSummary, RunningEntryResponse, ScreenshotDto, ScreenshotUploadRequest,
    ScreenshotUploadResponse, SignedUpload, TodaySummary, TrackingProject, TrackingSettings, TrackingTask, WeekSummary,
};
use quart_core::errors::{ClientError, ClientResult};
use quart_core::i18n::Locale;
use quart_core::ports::TokenHolder;
use quart_core::testing::{FakeApi, FakeTime, Mock};
use quart_core::time::Ms;

use super::{DAY, K1, NOA, P1, P2, SARA, U1, U2, iso};

/// Starts every device key.
pub const KEY_MARK: &str = "tok-";
/// The file store the signed links point at.
pub const STORE: &str = "store.test";

/* ---------- the device key ---------- */

pub struct FakeTokens {
    value: RefCell<Option<String>>,
    /// Every key saved, in order.
    pub saved: RefCell<Vec<String>>,
    pub clears: Cell<usize>,
    pub persistent: Cell<bool>,
    /// Another program holds the file of the key: it can't be deleted or replaced.
    pub held: Cell<bool>,
}

impl Default for FakeTokens {
    fn default() -> Self {
        Self {
            value: RefCell::default(),
            saved: RefCell::default(),
            clears: Cell::default(),
            persistent: Cell::new(true),
            held: Cell::default(),
        }
    }
}

impl FakeTokens {
    pub fn value(&self) -> Option<String> {
        self.value.borrow().clone()
    }

    pub fn set(&self, value: Option<&str>) {
        self.value.replace(value.map(str::to_owned));
    }

    fn check_free(&self) -> io::Result<()> {
        if self.held.get() { Err(io::ErrorKind::ResourceBusy.into()) } else { Ok(()) }
    }
}

#[async_trait(?Send)]
impl TokenHolder for FakeTokens {
    async fn load(&self) -> io::Result<Option<String>> {
        Ok(self.value())
    }

    async fn save(&self, token: &str) -> io::Result<()> {
        self.check_free()?;
        self.saved.borrow_mut().push(token.to_owned());
        self.set(Some(token));
        Ok(())
    }

    async fn clear(&self) -> io::Result<()> {
        self.clears.set(self.clears.get() + 1);
        self.check_free()?;
        self.set(None);
        Ok(())
    }

    fn persistent(&self) -> bool {
        self.persistent.get()
    }
}

/* ---------- what it holds ---------- */

/// The entries, in the order they first came.
#[derive(Default)]
pub struct Entries(RefCell<Vec<EntryDto>>);

impl Entries {
    pub fn all(&self) -> Vec<EntryDto> {
        self.0.borrow().clone()
    }

    pub fn get(&self, id: &str) -> Option<EntryDto> {
        self.0.borrow().iter().find(|e| e.id == id).cloned()
    }

    pub fn set(&self, entry: EntryDto) {
        let mut entries = self.0.borrow_mut();
        match entries.iter_mut().find(|e| e.id == entry.id) {
            Some(known) => *known = entry,
            None => entries.push(entry),
        }
    }

    /// Another device, or the web, closes an entry the server holds.
    pub fn close(&self, id: &str, hms: &str) {
        let known = self.get(id).expect("an entry the server holds");
        self.set(EntryDto { ended_at: Some(iso(hms)), ..known });
    }

    pub fn delete(&self, id: &str) {
        self.0.borrow_mut().retain(|e| e.id != id);
    }
}

pub struct BlockCall {
    pub at: Ms,
    pub blocks: Vec<BlockUpload>,
}

pub struct ShotCall {
    pub at: Ms,
    pub request: ScreenshotUploadRequest,
}

#[derive(Clone)]
pub struct Server {
    pub entries: Rc<Entries>,
    pub block_calls: Rc<RefCell<Vec<BlockCall>>>,
    pub shot_calls: Rc<RefCell<Vec<ShotCall>>>,
    time: FakeTime,
    tokens: Rc<FakeTokens>,
}

impl Server {
    /// Stores an entry change. Like the server: refused without the device key.
    pub fn store_entry(&self, id: &str, body: &EntryUpsert) -> ClientResult<EntryDto> {
        if self.tokens.value().is_none() {
            return Err(api_error(401, "unauthorized"));
        }
        let entry = stored(id, body);
        self.entries.set(entry.clone());
        Ok(entry)
    }

    /// Entry changes are stored again, after a test had them refused.
    pub fn takes_entries(&self, api: &FakeApi) {
        let server = self.clone();
        api.upsert_entry.answer(move |(id, body)| server.store_entry(&id, &body));
    }

    /// Blocks are accepted again, after a test had them refused.
    pub fn takes_blocks(&self, api: &FakeApi) {
        let server = self.clone();
        api.upload_blocks.answer(move |blocks| {
            let answer = accepted(&blocks);
            server.block_calls.borrow_mut().push(BlockCall { at: server.time.now(), blocks });
            Ok(answer)
        });
    }

    fn running(&self) -> RunningEntryResponse {
        RunningEntryResponse { entry: self.entries.all().into_iter().find(|e| e.ended_at.is_none()) }
    }
}

/// A server where everything works.
pub fn start(time: &FakeTime, tokens: &Rc<FakeTokens>) -> (Rc<FakeApi>, Server) {
    let api = FakeApi::default();
    let server = Server {
        entries: Rc::default(),
        block_calls: Rc::default(),
        shot_calls: Rc::default(),
        time: time.clone(),
        tokens: tokens.clone(),
    };
    give(&api.ping, ());
    // The code names who approved it (`FakeBrowser`).
    api.device_code.answer(|request| {
        let email = request.code.split_once(':').map_or("", |(_, email)| email).to_owned();
        let me = if email.starts_with("noa") { noa() } else { sara() };
        Ok(DeviceLoginResponse { token: format!("{KEY_MARK}{email}"), me })
    });
    give(&api.me, sara());
    give(&api.own_summary, summary_of(3600, 7200));
    give(&api.list_screenshots, Vec::new());
    refuse(&api.delete_screenshot, api_error(404, "not_found"));
    give(&api.heartbeat, ());
    server.takes_entries(&api);
    let entries = server.entries.clone();
    api.get_entry.answer(move |id| entries.get(&id).ok_or_else(|| api_error(404, "not_found")));
    let running = server.clone();
    api.running.answer(move |()| Ok(running.running()));
    server.takes_blocks(&api);
    let (shots, clock) = (server.shot_calls.clone(), time.clone());
    api.request_screenshot_upload.answer(move |request| {
        shots.borrow_mut().push(ShotCall { at: clock.now(), request });
        let to = |name: &str| SignedUpload { url: format!("https://{STORE}/{name}"), headers: BTreeMap::new() };
        Ok(ScreenshotUploadResponse { upload: to("full"), thumb_upload: to("thumb") })
    });
    give(&api.put_object, ());
    api.register_screenshot.answer(|request| {
        Ok(ScreenshotDto {
            id: request.screenshot_id,
            block_start: request.block_start,
            taken_at: request.taken_at,
            blurred: request.blurred,
            thumb_url: format!("https://{STORE}/thumb?signed"),
            deletable: false,
        })
    });
    (Rc::new(api), server)
}

/* ---------- scripting its answers ---------- */

/// Answers `value` from now on.
pub fn give<A: Clone + 'static, T: Clone + 'static>(call: &Mock<A, ClientResult<T>>, value: T) {
    call.answer(move |_| Ok(value.clone()));
}

pub fn give_once<A: Clone + 'static, T: Clone + 'static>(call: &Mock<A, ClientResult<T>>, value: T) {
    call.once(move |_| Ok(value.clone()));
}

/// Fails with `error` from now on.
pub fn refuse<A: Clone + 'static, T: 'static>(call: &Mock<A, ClientResult<T>>, error: ClientError) {
    call.answer(move |_| Err(error.clone()));
}

pub fn refuse_once<A: Clone + 'static, T: 'static>(call: &Mock<A, ClientResult<T>>, error: ClientError) {
    call.once(move |_| Err(error.clone()));
}

pub fn offline() -> ClientError {
    ClientError::network("offline")
}

pub fn api_error(status: u16, code: &str) -> ClientError {
    ClientError::api(status, code)
}

/* ---------- what it answers ---------- */

/// `GET /api/v1/me` for `U1` (Sara) or `U2` (Noa): an active company, one screenshot per block.
fn me_of(user_id: &str) -> MeResponse {
    let (name, email) = if user_id == U1 { ("Sara", SARA) } else { ("Noa", NOA) };
    MeResponse {
        user: MeUser { id: user_id.into(), name: name.into(), email: email.into(), locale: Locale::Fr },
        membership: Some(MeMembership { id: "m1".into(), role: "employee".into() }),
        company: MeCompany {
            id: "c1".into(),
            name: "Demo".into(),
            timezone: "Europe/Paris".into(),
            status: CompanyStatus::Active,
            tracking: TrackingSettings {
                screenshots_per_10_min: 1,
                blur_screenshots: false,
                idle_minutes: 5.0,
                track_window_titles: false,
                track_full_urls: false,
            },
        },
        projects: vec![
            TrackingProject {
                id: P1.into(),
                name: "Site".into(),
                tasks: vec![TrackingTask { id: K1.into(), name: "Design".into() }],
            },
            TrackingProject { id: P2.into(), name: "App".into(), tasks: Vec::new() },
        ],
    }
}

pub fn sara() -> MeResponse {
    me_of(U1)
}

pub fn noa() -> MeResponse {
    me_of(U2)
}

/// Sara's `me` with something changed.
pub fn sara_with(change: impl FnOnce(&mut MeResponse)) -> MeResponse {
    let mut me = sara();
    change(&mut me);
    me
}

pub fn summary_of(today: i64, week: i64) -> OwnSummary {
    OwnSummary {
        today: TodaySummary { work_day: DAY.into(), worked_seconds: today, activity: Some(0.5) },
        week: WeekSummary { worked_seconds: week },
    }
}

/// A desktop entry with no task, as the server stores it. No end: it runs.
pub fn entry(id: &str, project_id: &str, start: &str, end: Option<&str>) -> EntryDto {
    EntryDto {
        id: id.into(),
        project_id: project_id.into(),
        task_id: None,
        started_at: iso(start),
        ended_at: end.map(iso),
        source: EntrySource::Desktop,
        work_day: DAY.into(),
    }
}

/// An entry change as the server stores it.
pub fn stored(id: &str, body: &EntryUpsert) -> EntryDto {
    EntryDto {
        id: id.into(),
        project_id: body.project_id.clone(),
        task_id: body.task_id.clone(),
        started_at: body.started_at.clone(),
        ended_at: body.ended_at.clone(),
        source: body.source,
        work_day: DAY.into(),
    }
}

fn accepted(blocks: &[BlockUpload]) -> BlocksUploadResponse {
    BlocksUploadResponse { accepted: i64::try_from(blocks.len()).expect("a small count"), rejected: Vec::new() }
}

/// The same entry, closed at an instant of `DAY`.
pub fn ended(entry: EntryDto, hms: &str) -> EntryDto {
    EntryDto { ended_at: Some(iso(hms)), ..entry }
}
