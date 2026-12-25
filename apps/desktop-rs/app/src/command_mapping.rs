//! Every command does its own work, on a real tracker with fakes around it. Ports the two tests of
//! `apps/desktop/test/tracker.test.ts` whose mapping now lives in `commands.rs`: "the bridge handlers
//! map every command onto the tracker" and "the bridge maps the window controls to the window, the
//! rest to the tracker".

use std::cell::RefCell;
use std::collections::HashMap;
use std::io;
use std::rc::Rc;
use std::sync::mpsc::channel;
use std::time::Duration;

use async_trait::async_trait;
use quart_core::api::{
    BlocksUploadResponse, DeviceInfo, DeviceLoginResponse, EntryDto, OwnSummary, Platform, RunningEntryResponse, ScreenshotDto,
};
use quart_core::i18n::Locale;
use quart_core::ports::{
    AppSample, Capture, CompositeLayout, DisplayImage, EncodedShot, FetchedImage, ImageFetcher, InputHook, OnInput,
    PermissionKind, Permissions, PortError, ScreenCapturer, ShotEncoder, SignInGrant, SignInSource, SignInStop, TokenHolder,
    WindowSampler,
};
use quart_core::server_url::ServerSetting;
use quart_core::testing::{FakeApi, FakePower, FakeTime, MemFs};
use quart_core::time::{MINUTE_MS, parse_iso};
use quart_tracker::{Tracker, TrackerDeps};
use serde_json::{Value, json};
use tauri::ipc::CallbackFn;
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{App, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

use crate::commands::register;
use crate::engine::Engine;
use crate::tracking::Tracking;

const P1: &str = "44444444-4444-4444-8444-444444444444";
const P2: &str = "55555555-5555-4555-8555-555555555555";
const K1: &str = "66666666-6666-4666-8666-666666666666";
const SHOT: &str = "99999999-9999-4999-8999-999999999999";

/// Everything around the tracker, on the engine's thread, and what it was asked for.
#[derive(Default)]
struct World {
    asked: RefCell<Vec<String>>,
    key: RefCell<Option<String>>,
    /// Opened by `cancel`: until then the first sign-in waits for the person's browser.
    given_up: tokio::sync::Notify,
    sign_ins: RefCell<usize>,
    missing: RefCell<Vec<PermissionKind>>,
}

thread_local! {
    static WORLD: RefCell<Option<(Rc<World>, FakeTime)>> = const { RefCell::new(None) };
}

fn world() -> (Rc<World>, FakeTime) {
    WORLD.with_borrow(|w| w.clone().expect("the engine's thread"))
}

impl World {
    fn note(&self, what: impl Into<String>) {
        self.asked.borrow_mut().push(what.into());
    }
}

#[async_trait(?Send)]
impl SignInSource for World {
    async fn request(&self, device: &DeviceInfo) -> Result<SignInGrant, SignInStop> {
        self.note(format!("sign-in page for {}", device.device_name));
        let first = self.sign_ins.replace_with(|n| *n + 1) == 0;
        if first {
            self.given_up.notified().await;
            return Err(SignInStop::Cancelled);
        }
        Ok(SignInGrant { code: "code".into(), verifier: "secret".into() })
    }
    fn reopen(&self) {
        self.note("sign-in page again");
    }
    fn cancel(&self) {
        self.note("sign-in given up");
        self.given_up.notify_one();
    }
}

#[async_trait(?Send)]
impl TokenHolder for World {
    async fn load(&self) -> io::Result<Option<String>> {
        Ok(self.key.borrow().clone())
    }
    async fn save(&self, token: &str) -> io::Result<()> {
        self.key.replace(Some(token.to_owned()));
        Ok(())
    }
    async fn clear(&self) -> io::Result<()> {
        if self.key.take().is_some() {
            self.note("device key deleted");
        }
        Ok(())
    }
    fn persistent(&self) -> bool {
        true
    }
}

impl Permissions for World {
    fn missing(&self) -> Result<Vec<PermissionKind>, PortError> {
        Ok(self.missing.borrow().clone())
    }
}

impl InputHook for World {
    fn start(&self, _on_input: OnInput) -> Result<(), PortError> {
        Ok(())
    }
    fn stop(&self) {}
}

#[async_trait(?Send)]
impl WindowSampler for World {
    async fn sample(&self, _include_title: bool) -> Option<AppSample> {
        None
    }
}

#[async_trait(?Send)]
impl ScreenCapturer for World {
    async fn capture_all(&self) -> Result<Capture, PortError> {
        Ok(Capture::default())
    }
}

#[async_trait(?Send)]
impl ShotEncoder for World {
    async fn encode(&self, _: HashMap<String, DisplayImage>, _: CompositeLayout, _: bool) -> Result<EncodedShot, PortError> {
        Err("nothing was captured".into())
    }
}

#[async_trait(?Send)]
impl ImageFetcher for World {
    async fn fetch(&self, url: &str) -> Result<FetchedImage, PortError> {
        self.note(format!("picture {url}"));
        Ok(FetchedImage { content_type: "image/webp".into(), bytes: b"webp".into() })
    }
}

fn login() -> DeviceLoginResponse {
    let me = json!({
        "user": { "id": "u1", "name": "Sara", "email": "sara@demo.quart", "locale": "fr" },
        "company": { "name": "Demo", "status": "active", "tracking": {
            "screenshotsPer10Min": 1, "blurScreenshots": false, "idleMinutes": 5, "trackWindowTitles": false } },
        "projects": [
            { "id": P1, "name": "Site", "tasks": [{ "id": K1, "name": "Maquettes" }] },
            { "id": P2, "name": "Mobile", "tasks": [] },
        ],
    });
    DeviceLoginResponse { token: "key-1".into(), me: serde_json::from_value(me).unwrap() }
}

/// A started tracker, nobody signed in, on a server that answers.
async fn start() -> Result<Rc<Tracking>, PortError> {
    let time = FakeTime::new(parse_iso("2026-11-09T09:00:00.000Z").unwrap());
    let world = Rc::new(World::default());
    WORLD.set(Some((world.clone(), time.clone())));

    let api = Rc::new(FakeApi::default());
    api.ping.answer(|()| Ok(()));
    api.device_code.answer(|_| Ok(login()));
    api.me.answer(|()| Ok(login().me));
    api.running.answer(|()| Ok(RunningEntryResponse { entry: None }));
    api.heartbeat.answer(|_| Ok(()));
    api.upload_blocks.answer(|blocks| Ok(BlocksUploadResponse { accepted: blocks.len() as i64, rejected: vec![] }));
    api.upsert_entry.answer(|(id, body)| {
        let (project_id, task_id, source) = (body.project_id, body.task_id, body.source);
        Ok(EntryDto {
            id,
            project_id,
            task_id,
            started_at: body.started_at,
            ended_at: body.ended_at,
            source,
            work_day: String::new(),
        })
    });
    api.own_summary.answer(|()| {
        let summary: OwnSummary = serde_json::from_value(json!({
            "today": { "workDay": "2026-11-09", "workedSeconds": 60, "activity": null },
            "week": { "workedSeconds": 60 },
        }))
        .unwrap();
        Ok(summary)
    });
    api.list_screenshots.answer(|_| {
        let shot: ScreenshotDto = serde_json::from_value(json!({
            "id": SHOT, "blockStart": "2026-11-09T08:40:00.000Z", "takenAt": "2026-11-09T08:45:00.000Z",
            "blurred": false, "thumbUrl": "https://store.test/thumb", "deletable": true,
        }))
        .unwrap();
        Ok(vec![shot])
    });
    let deletions = world.clone();
    api.delete_screenshot.answer(move |id| {
        deletions.note(format!("deletion of {id}"));
        Ok(serde_json::from_value(json!({ "removedSeconds": 60 })).unwrap())
    });

    let opened = world.clone();
    let tracker = Tracker::new(TrackerDeps {
        data_dir: "/data".into(),
        fs: MemFs::new(),
        clock: Rc::new(time.clone()),
        scheduler: Rc::new(time.clone()),
        rand: Rc::new(|| 0.5),
        new_id: Rc::new(quart_core::ids::new_id),
        power: Rc::new(FakePower::default()),
        client: api,
        tokens: world.clone(),
        sign_in: world.clone(),
        input: world.clone(),
        sampler: world.clone(),
        capturer: world.clone(),
        encoder: world.clone(),
        images: world.clone(),
        platform: Platform::Windows,
        device_name: "PC".into(),
        system_locale: Locale::Fr,
        permissions: Some(world.clone()),
        open_url: Rc::new(move |url| {
            opened.note(format!("page {url}"));
            Ok(())
        }),
        server: Rc::new(ServerSetting::new("https://quart.example.test")),
        custom_server: true,
        seller_contact: String::new(),
        log: Rc::new(|line| assert!(line.starts_with("Screen capture failed"), "unexpected log line: {line}")),
    });
    tracker.start().await?;
    let watched = tracker.clone();
    time.set_settle(move || {
        let tracker = watched.clone();
        Box::pin(async move { tracker.settled().await })
    });
    Ok(Tracking::around(tracker))
}

struct Bridge {
    app: App<MockRuntime>,
    engine: Engine<Tracking>,
    window: WebviewWindow<MockRuntime>,
}

fn bridge() -> Bridge {
    let (engine, jobs) = Engine::channel();
    jobs.spawn(start, |started| assert!(started.is_ok())).unwrap();
    let app = register(mock_builder(), engine.clone()).build(tauri::generate_context!(test = true)).unwrap();
    let window = WebviewWindowBuilder::new(&app, "main", WebviewUrl::default()).build().unwrap();
    Bridge { app, engine, window }
}

fn call(window: &WebviewWindow<MockRuntime>, command: &str, args: Value) -> Value {
    let request = InvokeRequest {
        cmd: command.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: "http://tauri.localhost/".parse().unwrap(),
        body: json!({ "args": args }).into(),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.into(),
    };
    get_ipc_response(window, request).unwrap_or_else(|e| panic!("{command}: {e}")).deserialize().unwrap()
}

impl Bridge {
    fn call(&self, command: &str, args: Value) -> Value {
        call(&self.window, command, args)
    }

    fn view(&self) -> Value {
        self.call("get_view", json!([]))
    }

    /// Runs on the engine's thread, once what the last command left to do is over.
    fn there<R: Send + 'static>(&self, look: impl FnOnce(&World) -> R + Send + 'static) -> R {
        let answer = self.engine.ask(move |tracking| {
            let tracker = tracking.tracker.clone();
            Box::pin(async move {
                tracker.settled().await;
                look(&world().0)
            })
        });
        tauri::async_runtime::block_on(answer).unwrap()
    }

    /// What was asked of the world since the last time.
    fn asked(&self) -> Vec<String> {
        self.there(|world| world.asked.take())
    }

    /// `ms` pass without a key or a mouse move.
    fn pass(&self, ms: i64) {
        let answer = self.engine.ask(move |_| Box::pin(async move { world().1.advance(ms).await }));
        tauri::async_runtime::block_on(answer).unwrap();
    }

    fn timer(&self) -> (Value, Value, Value) {
        let timer = self.view()["timer"].take();
        (timer["status"].clone(), timer["projectId"].clone(), timer["taskId"].clone())
    }
}

#[test]
fn every_command_does_its_own_work() {
    let b = bridge();
    let none = Vec::<String>::new();
    let running = |project: &str, task: Value| (json!("running"), json!(project), task);
    let stopped = (json!("stopped"), Value::Null, Value::Null);

    // The sign-in: its page, the same page again, and giving up.
    assert_eq!(b.view()["signedIn"], json!(false));
    std::thread::scope(|s| {
        let waiting = s.spawn(|| call(&b.window, "sign_in", json!([])));
        while b.view()["browserSignIn"] != json!(true) {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(b.there(|w| w.asked.take()), ["sign-in page for PC"]);
        assert_eq!(b.call("reopen_sign_in", json!([])), Value::Null);
        assert_eq!(b.there(|w| w.asked.take()), ["sign-in page again"]);
        assert_eq!(b.call("cancel_sign_in", json!([])), Value::Null);
        assert_eq!(waiting.join().unwrap()["code"], json!("cancelled"));
    });
    assert_eq!(b.asked(), ["sign-in given up"]);
    assert_eq!(b.view()["signedIn"], json!(false));
    assert_eq!(b.call("set_server_url", json!(["https://a.example.com"])), json!({ "ok": true }));
    assert_eq!(b.view()["serverUrl"], json!("https://a.example.com"));
    assert_eq!(b.call("set_server_url", json!([null])), json!({ "ok": true }));
    assert_eq!(b.view()["serverUrl"], json!("https://quart.example.test"));
    assert_eq!(b.call("sign_in", json!([])), json!({ "ok": true }));
    assert_eq!(b.asked(), ["sign-in page for PC"]);
    assert_eq!(b.view()["signedIn"], json!(true));
    assert_eq!(b.call("set_server_url", json!(["https://a.example.com"]))["code"], json!("signed_in"));

    // A notice's button.
    b.there(|w| w.missing.replace(vec![PermissionKind::Screen]));
    assert_eq!(b.call("start", json!([P1, null])), Value::Null);
    assert_eq!(b.timer(), stopped);
    assert_eq!(b.view()["notices"][0]["id"], json!("mac_permissions"));
    assert_eq!(b.asked(), none);
    assert_eq!(b.call("run_notice_action", json!(["mac_permissions"])), Value::Null);
    assert_eq!(b.asked(), ["page x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"]);
    b.there(|w| w.missing.take());

    // The timer.
    assert_eq!(b.call("start", json!([P1, K1])), Value::Null);
    assert_eq!(b.timer(), running(P1, json!(K1)));
    b.pass(MINUTE_MS);
    assert_eq!(b.call("switch_to", json!([P2, null])), Value::Null);
    assert_eq!(b.timer(), running(P2, Value::Null));
    b.pass(MINUTE_MS);
    assert_eq!(b.call("stop", json!([])), Value::Null);
    assert_eq!(b.timer(), stopped);
    assert_eq!(b.view()["signedIn"], json!(true));

    // The three answers to the idle question.
    for (answer, still_runs, same_entry) in
        [("keep", true, true), ("discard_continue", true, false), ("discard_stop", false, false)]
    {
        b.call("start", json!([P1, null]));
        let entry = b.view()["timer"]["entryId"].clone();
        b.pass(6 * MINUTE_MS);
        assert_ne!(b.view()["idlePrompt"], Value::Null, "{answer}");
        assert_eq!(b.call("resolve_idle", json!([answer])), Value::Null);
        let view = b.view();
        assert_eq!(view["idlePrompt"], Value::Null, "{answer}");
        assert_eq!(view["timer"]["status"] == json!("running"), still_runs, "{answer}");
        assert_eq!(view["timer"]["entryId"] == entry, same_entry, "{answer}");
        b.call("stop", json!([]));
    }
    assert_eq!(b.asked(), none);

    // The screens could not be captured meanwhile (`World` has none): a notice, and its cross.
    assert_eq!(b.view()["notices"][0]["id"], json!("capture_failed"));
    assert_eq!(b.call("dismiss_notice", json!(["capture_failed"])), Value::Null);
    assert_eq!(b.view()["notices"], json!([]));

    // Today's screenshots.
    assert_eq!(b.call("shot_thumb", json!([SHOT])), json!("data:image/webp;base64,d2VicA=="));
    assert_eq!(b.asked(), ["picture https://store.test/thumb"]);
    assert_eq!(b.call("delete_screenshot", json!([SHOT])), json!({ "ok": true }));
    assert_eq!(b.asked(), [format!("deletion of {SHOT}")]);

    // The rest.
    assert_eq!(b.view()["locale"], json!("fr"));
    assert_eq!(b.call("set_locale", json!(["en"])), Value::Null);
    assert_eq!(b.view()["locale"], json!("en"));
    assert_eq!(b.call("open_web_dashboard", json!([])), Value::Null);
    assert_eq!(b.asked(), ["page https://quart.example.test/"]);
    assert_eq!(b.call("sign_out", json!([])), Value::Null);
    assert_eq!(b.view()["signedIn"], json!(false));
    assert_eq!(b.asked(), ["device key deleted"]);
}

#[test]
fn the_window_controls_reach_the_window_and_only_close_asks_it_to_close() {
    let Bridge { app, window, .. } = bridge();
    let (tell, told) = channel();
    let asks = std::thread::spawn(move || {
        assert_eq!(call(&window, "window_control", json!(["minimize"])), Value::Null);
        // Longer than the test runtime takes to look at its messages.
        let after_minimize = told.recv_timeout(Duration::from_millis(2500));
        assert_eq!(call(&window, "window_control", json!(["close"])), Value::Null);
        (after_minimize, told.recv_timeout(Duration::from_secs(10)))
    });
    // Ends when the only window is closed.
    app.run(move |_, event| {
        if let RunEvent::WindowEvent { label, event: WindowEvent::CloseRequested { .. }, .. } = event {
            tell.send(label).unwrap();
        }
    });
    let (after_minimize, after_close) = asks.join().unwrap();
    assert!(after_minimize.is_err(), "minimizing asked the window to close");
    assert_eq!(after_close.as_deref(), Ok("main"));
}
