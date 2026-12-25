//! The desktop tracker (`apps/desktop/src/main/tracker.ts`): drives the timer, the activity
//! counters, idle detection, screenshots, the outbox and its sync, heartbeats and settings, and
//! builds the view the window shows.
//!
//! Tracking only while the timer runs: the input hook, window sampling and screen capture are on
//! only while signed in, the timer runs, the machine is awake and no idle prompt is open.

use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

use quart_core::api::Platform;
use quart_core::bridge::{AppView, BridgeResult, IdleResolution};
use quart_core::fs::FileSystem;
use quart_core::i18n::Locale;
use quart_core::ports::{
    ImageFetcher, InputHook, Log, NewId, OpenUrl, Permissions, PortError, PowerMonitor, QuartApi, Rand, ScreenCapturer,
    ShotEncoder, SignInSource, TokenHolder, WindowSampler,
};
use quart_core::schedule::{Guard, Scheduler};
use quart_core::server_url::ServerSetting;
use quart_core::task::LocalFuture;
use quart_core::time::Clock;

pub struct TrackerDeps {
    /// Holds outbox.json, timer.json, session.json, config.json and pending-shots/.
    pub data_dir: PathBuf,
    pub fs: Rc<dyn FileSystem>,
    pub clock: Rc<dyn Clock>,
    pub scheduler: Rc<dyn Scheduler>,
    /// For the screenshot moments.
    pub rand: Rand,
    pub new_id: NewId,
    pub power: Rc<dyn PowerMonitor>,
    pub client: Rc<dyn QuartApi>,
    pub tokens: Rc<dyn TokenHolder>,
    pub sign_in: Rc<dyn SignInSource>,
    pub input: Rc<dyn InputHook>,
    pub sampler: Rc<dyn WindowSampler>,
    pub capturer: Rc<dyn ScreenCapturer>,
    pub encoder: Rc<dyn ShotEncoder>,
    pub images: Rc<dyn ImageFetcher>,
    pub platform: Platform,
    pub device_name: String,
    /// The language before anyone signs in.
    pub system_locale: Locale,
    /// macOS only.
    pub permissions: Option<Rc<dyn Permissions>>,
    pub open_url: OpenUrl,
    /// The address the API client reads; the tracker loads and saves a custom one.
    pub server: Rc<ServerSetting>,
    /// Whether that address may be changed: development builds only.
    pub custom_server: bool,
    pub seller_contact: String,
    pub log: Log,
}

/// Every command starts when it is called, not when its future is first polled, and runs to its
/// end even if nobody waits for it.
pub struct Tracker {
    deps: TrackerDeps,
}

/// A command that could not be carried out and says nothing to the person: the window logs it.
pub type CommandResult = Result<(), PortError>;

#[expect(unused_variables, reason = "not written yet")]
impl Tracker {
    pub fn new(deps: TrackerDeps) -> Rc<Self> {
        Rc::new(Self { deps })
    }

    /// Loads the session, the outbox and the timer. With a saved device key the person is signed in.
    pub fn start(self: &Rc<Self>) -> LocalFuture<CommandResult> {
        let _ = &self.deps;
        todo!()
    }

    /// Stops everything this tracker runs; nothing is flushed (see `shutdown`).
    pub fn dispose(&self) {
        todo!()
    }

    /// The app ends: stop the timer at this instant, queue what was counted, try to send it for
    /// `drain`, then dispose. Called again, it gives the same run.
    pub fn shutdown(self: &Rc<Self>, drain: Duration) -> LocalFuture {
        todo!()
    }

    /// Resolves once the background work in flight (flushes, sync, refreshes, view updates) is done.
    pub fn settled(self: &Rc<Self>) -> LocalFuture {
        todo!()
    }

    pub fn view(&self) -> AppView {
        todo!()
    }

    /// Calls `listener` with every new view until the guard is dropped.
    pub fn on_view(&self, listener: Rc<dyn Fn(&AppView)>) -> Guard {
        todo!()
    }

    /// Signs in through the browser. Called again while it runs, it gives the same run.
    pub fn sign_in(self: &Rc<Self>) -> LocalFuture<BridgeResult> {
        todo!()
    }

    /// Gives up the sign-in waiting for the browser.
    pub fn cancel_sign_in(&self) {
        todo!()
    }

    /// Opens the sign-in page again.
    pub fn reopen_sign_in(&self) {
        todo!()
    }

    pub fn sign_out(self: &Rc<Self>) -> LocalFuture<CommandResult> {
        todo!()
    }

    pub fn start_timer(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) -> LocalFuture<CommandResult> {
        todo!()
    }

    pub fn switch_to(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) -> LocalFuture<CommandResult> {
        todo!()
    }

    pub fn stop(self: &Rc<Self>) -> LocalFuture<CommandResult> {
        todo!()
    }

    pub fn resolve_idle(self: &Rc<Self>, choice: IdleResolution) -> LocalFuture<CommandResult> {
        todo!()
    }

    /// Deletes one of the person's screenshots, with its 10-minute slot (online only).
    pub fn delete_screenshot(self: &Rc<Self>, id: &str) -> LocalFuture<BridgeResult> {
        todo!()
    }

    pub fn set_locale(self: &Rc<Self>, locale: Locale) {
        todo!()
    }

    /// Sets the server address while signed out (development builds only); `None` is the default.
    pub fn set_server_url(self: &Rc<Self>, url: Option<&str>) -> LocalFuture<BridgeResult> {
        todo!()
    }

    pub fn open_web_dashboard(&self) {
        todo!()
    }

    /// The thumbnail of one of today's screenshots as a `data:` URL.
    pub fn shot_thumb(self: &Rc<Self>, id: &str) -> LocalFuture<Option<String>> {
        todo!()
    }

    /// Reads the macOS permissions again (the app regained focus).
    pub fn recheck_permissions(self: &Rc<Self>) {
        todo!()
    }

    pub fn run_notice_action(self: &Rc<Self>, id: &str) {
        todo!()
    }

    pub fn dismiss_notice(self: &Rc<Self>, id: &str) {
        todo!()
    }
}
