//! The tracker with everything around it faked, for tests that need to look inside it. The behaviour
//! seen from outside is tested in the crate's `tests` folder.

mod any_order;
mod meetings;
mod original_flaws;

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::io;
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::api::{
    BlocksUploadResponse, DeviceInfo, DeviceLoginResponse, EntryDto, EntryUpsert, Platform, RunningEntryResponse,
};
use quart_core::i18n::Locale;
use quart_core::ports::{
    AppSample, Bounds, Capture, CompositeLayout, DisplayImage, DisplayInfo, EncodedShot, FetchedImage, ImageFetcher, InputHook,
    InputKind, OnInput, PortError, ScreenCapturer, ShotEncoder, SignInGrant, SignInSource, SignInStop, TokenHolder,
    WindowSampler,
};
use quart_core::server_url::ServerSetting;
use quart_core::testing::{FakeApi, FakePower, FakeTime, MemFs, Mock};
use quart_core::time::parse_iso;

use crate::{Tracker, TrackerDeps};

const START: &str = "2026-11-09T09:00:00.000Z";
const PROJECT: &str = "22222222-2222-4222-8222-222222222222";

/// The computer around the tracker: what it was asked, and nothing captured.
#[derive(Default)]
struct Computer {
    hook: RefCell<Option<OnInput>>,
    key: RefCell<Option<String>>,
}

impl InputHook for Computer {
    fn start(&self, on_input: OnInput) -> Result<(), PortError> {
        self.hook.replace(Some(on_input));
        Ok(())
    }
    fn stop(&self) {
        self.hook.take();
    }
}

#[async_trait(?Send)]
impl TokenHolder for Computer {
    async fn load(&self) -> io::Result<Option<String>> {
        Ok(self.key.borrow().clone())
    }
    async fn save(&self, token: &str) -> io::Result<()> {
        self.key.replace(Some(token.to_owned()));
        Ok(())
    }
    async fn clear(&self) -> io::Result<()> {
        self.key.take();
        Ok(())
    }
    fn persistent(&self) -> bool {
        true
    }
}

#[async_trait(?Send)]
impl WindowSampler for Computer {
    async fn sample(&self, _include_title: bool) -> Option<AppSample> {
        Some(AppSample { app: "Code".into(), title: None })
    }
}

#[async_trait(?Send)]
impl ScreenCapturer for Computer {
    async fn capture_all(&self) -> Result<Capture, PortError> {
        let display = DisplayInfo { id: "1".into(), bounds: Bounds { x: 0, y: 0, width: 1, height: 1 } };
        let image = DisplayImage { width: 1, height: 1, bgrx: vec![0; 4] };
        Ok(Capture { displays: vec![display], images: [("1".to_owned(), image)].into() })
    }
}

#[async_trait(?Send)]
impl ShotEncoder for Computer {
    async fn encode(&self, _: HashMap<String, DisplayImage>, _: CompositeLayout, _: bool) -> Result<EncodedShot, PortError> {
        Ok(EncodedShot { full: vec![1], thumb: vec![1], width: 1, height: 1 })
    }
}

#[async_trait(?Send)]
impl ImageFetcher for Computer {
    async fn fetch(&self, _url: &str) -> Result<FetchedImage, PortError> {
        Err("no thumbnail".into())
    }
}

/// The person's browser, which approves at once unless the test says otherwise.
struct Browser {
    request: Mock<(), Result<SignInGrant, SignInStop>>,
    cancelled: Cell<usize>,
}

#[async_trait(?Send)]
impl SignInSource for Browser {
    async fn request(&self, _device: &DeviceInfo) -> Result<SignInGrant, SignInStop> {
        self.request.call(()).await
    }
    fn reopen(&self) {}
    fn cancel(&self) {
        self.cancelled.set(self.cancelled.get() + 1);
    }
}

fn grant() -> SignInGrant {
    SignInGrant { code: "code".into(), verifier: "secret".into() }
}

fn login() -> DeviceLoginResponse {
    let me = serde_json::json!({
        "user": { "id": "u1", "name": "Sara", "email": "sara@demo.quart", "locale": "fr" },
        "company": { "name": "Demo", "status": "active", "tracking": {
            "screenshotsPer10Min": 0, "blurScreenshots": false, "idleMinutes": 5, "trackWindowTitles": false } },
        "projects": [{ "id": PROJECT, "name": "Site", "tasks": [] }],
    });
    DeviceLoginResponse { token: "key-1".into(), me: serde_json::from_value(me).unwrap() }
}

fn stored((id, body): (String, EntryUpsert)) -> EntryDto {
    EntryDto {
        id,
        project_id: body.project_id,
        task_id: body.task_id,
        started_at: body.started_at,
        ended_at: body.ended_at,
        source: body.source,
        work_day: String::new(),
    }
}

struct World {
    tracker: Rc<Tracker>,
    time: FakeTime,
    fs: Rc<MemFs>,
    api: Rc<FakeApi>,
    browser: Rc<Browser>,
    computer: Rc<Computer>,
    power: FakePower,
    log: Rc<RefCell<Vec<String>>>,
}

impl World {
    async fn new() -> Self {
        let time = FakeTime::new(parse_iso(START).unwrap());
        let api = Rc::new(FakeApi::default());
        api.ping.answer(|()| Ok(()));
        api.device_code.answer(|_| Ok(login()));
        api.me.answer(|()| Ok(login().me));
        api.running.answer(|()| Ok(RunningEntryResponse { entry: None }));
        api.upsert_entry.answer(|sent| Ok(stored(sent)));
        api.upload_blocks.answer(|blocks| Ok(BlocksUploadResponse { accepted: blocks.len() as i64, rejected: vec![] }));
        api.heartbeat.answer(|_| Ok(()));
        let browser = Rc::new(Browser { request: Mock::new(|()| Ok(grant())), cancelled: Cell::default() });
        let (computer, power, log) = (Rc::new(Computer::default()), FakePower::default(), Rc::<RefCell<Vec<String>>>::default());
        let (ids, lines) = (Cell::new(0), log.clone());
        let fs = MemFs::new();
        let tracker = Tracker::new(TrackerDeps {
            data_dir: "/data".into(),
            fs: fs.clone(),
            clock: Rc::new(time.clone()),
            scheduler: Rc::new(time.clone()),
            rand: Rc::new(|| 0.5),
            new_id: Rc::new(move || {
                ids.set(ids.get() + 1);
                format!("00000000-0000-4000-8000-{:012}", ids.get())
            }),
            power: Rc::new(power.clone()),
            client: api.clone(),
            tokens: computer.clone(),
            sign_in: browser.clone(),
            input: computer.clone(),
            sampler: computer.clone(),
            capturer: computer.clone(),
            encoder: computer.clone(),
            images: computer.clone(),
            platform: Platform::Windows,
            device_name: "PC".into(),
            system_locale: Locale::En,
            permissions: None,
            open_url: Rc::new(|_| Ok(())),
            server: Rc::new(ServerSetting::new("https://quart.example.test")),
            custom_server: false,
            seller_contact: String::new(),
            log: Rc::new(move |line| lines.borrow_mut().push(line.to_owned())),
        });
        let world = Self { tracker, time, fs, api, browser, computer, power, log };
        world.tracker.start().await.unwrap();
        world
    }

    async fn signed_in() -> Self {
        let world = Self::new().await;
        world.tracker.sign_in().await.unwrap();
        world.tracker.settled().await;
        world
    }

    fn press_a_key(&self) {
        let hook = self.computer.hook.borrow().clone();
        hook.expect("the input hook is on")(InputKind::Keyboard, self.time.now());
    }

    /// `(id, ended_at)` of each entry sent.
    fn entries_sent(&self) -> Vec<(String, Option<String>)> {
        self.api.upsert_entry.calls().into_iter().map(|(id, body)| (id, body.ended_at)).collect()
    }

    /// Nothing is left that could fire, count or hear anything.
    fn assert_over(&self) {
        assert_eq!(self.time.active(), 0, "schedules");
        assert_eq!(self.power.listeners(), 0, "power listeners");
        assert!(self.computer.hook.borrow().is_none(), "the input hook");
    }
}
