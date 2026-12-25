//! The desktop tracker (`apps/desktop/src/main/tracker.ts`): drives the timer, the activity
//! counters, idle detection, screenshots, the outbox and its sync, heartbeats and settings, and
//! builds the view the window shows.
//!
//! Tracking only while the timer runs: the input hook, window sampling and screen capture are on
//! only while signed in, the timer runs, the machine is awake and no idle prompt is open.
//!
//! Time model:
//! - "Counting": the accumulator's tracked interval is open (`counting::Segment`s label it with
//!   the entry).
//! - Idle: once nobody touched the keyboard or mouse for the company's idle minutes, counting stops
//!   back at the last input and the prompt opens. "Keep" counts the span again, as idle; "discard"
//!   stops the entry at the start of the span (and may start a new one). Only the person keeps: a
//!   prompt ended any other way (Stop, a start or a switch, quitting, a sign-out, a 401, read-only)
//!   is a discard, and one whose timer ended elsewhere closes as discarded. The same timer under a
//!   new id keeps it open.
//! - A 10-minute block is flushed for good only once no idle decision, pending or still possible,
//!   can change it; a screenshot is queued under the same rule. A stop, a suspend and a shutdown
//!   also queue a snapshot of the open block (safe: the last upload of a slot wins).
//! - Sleep: counting stops at the suspend; on resume after more than the idle minutes the prompt
//!   opens on the start of the sleep. The sleep itself is never counted.
//!
//! Modules:
//! - `session`: the launch, the outbox, timer and engine in use, the shutdown;
//! - `account`, `sign_in`, `set_aside`: who is signed in, and whose queue it is;
//! - `company`: the company's settings and status; `reach`: whether the server answers;
//! - `timer_ops`, `counting`, `idle_prompt`, `power`: from the timer's state to counted time;
//! - `sensing`, `blocks`, `shots`: what is counted, and how it reaches the outbox;
//! - `sync_loop`, `deletion`, `totals`: the server's side;
//! - `view`, `notices`, `cache`: what the window shows and what the disk keeps;
//! - `eager`: work that begins when it is asked for, as in JavaScript; `under_way`: what must be
//!   left alone until it ends.
//!
//! No `RefCell` borrow is held across an await or while calling a dependency or a method of
//! `Tracker`: listeners call back.

mod account;
mod blocks;
mod cache;
mod company;
mod counting;
mod deletion;
mod eager;
mod idle_prompt;
mod notices;
mod power;
mod reach;
mod sensing;
mod session;
mod set_aside;
mod shots;
mod sign_in;
mod sync_loop;
mod timer_ops;
mod totals;
mod under_way;
mod view;

#[cfg(test)]
mod tests;

use std::cell::{Cell, RefCell};
use std::fmt::Display;
use std::future::Future;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

use futures_util::FutureExt;
use futures_util::future::Shared;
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
use quart_core::task::{LocalFuture, Serial, TaskGroup};
use quart_core::time::{Clock, Ms};

use crate::eager::{begin, begin_in};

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
    /// `deps.client`, telling the tracker whether each call reached the server.
    net: Rc<dyn QuartApi>,
    /// The background work: what [`Tracker::settled`] waits for.
    tasks: Rc<TaskGroup>,
    disposed: Cell<bool>,
    shutting_down: RefCell<Option<Shared<LocalFuture>>>,

    session: RefCell<Option<Rc<session::Session>>>,
    account: account::Account,
    cache: RefCell<cache::SessionCache>,
    /// The writes of `session.json`, one at a time.
    cache_writes: Serial,
    company: company::Company,
    reach: reach::Reach,

    /// The timer ran at its last change: a change to stopped is a stop to remember.
    was_running: Cell<bool>,
    /// Starts and switches in flight: an account change waits for them.
    timer_ops: Rc<TaskGroup>,
    /// Stops being written: nothing is counted from the press on.
    stops: under_way::UnderWay,
    counting: counting::Counting,
    prompt: RefCell<Option<Rc<idle_prompt::Prompt>>>,
    power: power::Power,

    sensing: sensing::Sensing,
    blocks: blocks::Blocks,
    shots: shots::Shots,

    sync: sync_loop::SyncLoop,
    totals: totals::Totals,
    view: view::ViewState,
    notices: notices::Notices,
}

/// A command that could not be carried out and says nothing to the person: the window logs it.
pub type CommandResult = Result<(), PortError>;

impl Tracker {
    pub fn new(deps: TrackerDeps) -> Rc<Self> {
        Rc::new_cyclic(|me| Self {
            net: Rc::new(reach::WatchedApi::new(deps.client.clone(), me.clone())),
            deps,
            tasks: Rc::default(),
            disposed: Cell::default(),
            shutting_down: RefCell::default(),
            session: RefCell::default(),
            account: account::Account::default(),
            cache: RefCell::default(),
            cache_writes: Serial::default(),
            company: company::Company::default(),
            reach: reach::Reach::default(),
            was_running: Cell::default(),
            timer_ops: Rc::default(),
            stops: under_way::UnderWay::default(),
            counting: counting::Counting::default(),
            prompt: RefCell::default(),
            power: power::Power::default(),
            sensing: sensing::Sensing::default(),
            blocks: blocks::Blocks::default(),
            shots: shots::Shots::default(),
            sync: sync_loop::SyncLoop::default(),
            totals: totals::Totals::default(),
            view: view::ViewState::default(),
            notices: notices::Notices::default(),
        })
    }

    /* ---------- lifecycle ---------- */

    /// Loads the session, the outbox and the timer. With a saved device key the person is signed in
    /// (offline too, from the cached settings) and a timer left running is reconciled: after a gap
    /// longer than the idle minutes since the last sign of life (a crash), the idle prompt opens.
    pub fn start(self: &Rc<Self>) -> LocalFuture<CommandResult> {
        begin(self.clone().do_start())
    }

    /// Stops everything this tracker runs; nothing is flushed (see `shutdown`).
    pub fn dispose(&self) {
        if self.disposed.get() {
            return;
        }
        self.give_up_sign_in();
        self.stop_loops();
        self.stop_sensing();
        self.disposed.set(true);
        self.detach_power();
        if let Some(session) = self.session() {
            session.stop_listening();
        }
        let listeners = self.view.listeners.take();
        drop(listeners);
    }

    /// The app ends: stop the timer at this instant, queue what was counted, try to send it for
    /// `drain` (nothing is sent when it is zero), then dispose. Called again, it gives the same run.
    pub fn shutdown(self: &Rc<Self>, drain: Duration) -> LocalFuture {
        let running = self.shutting_down.borrow().clone();
        let run = running.unwrap_or_else(|| {
            self.give_up_sign_in();
            let run = begin(self.clone().do_shutdown(drain)).shared();
            self.shutting_down.replace(Some(run.clone()));
            run
        });
        Box::pin(run)
    }

    /// Resolves once the background work in flight (flushes, sync, refreshes, view updates) is done.
    pub fn settled(self: &Rc<Self>) -> LocalFuture {
        let tasks = self.tasks.clone();
        Box::pin(async move { tasks.idle().await })
    }

    /* ---------- the view ---------- */

    pub fn view(&self) -> AppView {
        self.build_view()
    }

    /// Calls `listener` with every new view until the guard is dropped.
    pub fn on_view(&self, listener: Rc<dyn Fn(&AppView)>) -> Guard {
        self.view.add_listener(listener)
    }

    /* ---------- the account ---------- */

    /// Signs in through the browser. Called again while it runs, it gives the same run; it waits
    /// for a sign-out in flight.
    pub fn sign_in(self: &Rc<Self>) -> LocalFuture<BridgeResult> {
        self.queue_sign_in()
    }

    /// Gives up the sign-in waiting for the browser.
    pub fn cancel_sign_in(&self) {
        self.give_up_sign_in();
    }

    /// Opens the sign-in page again.
    pub fn reopen_sign_in(&self) {
        self.deps.sign_in.reopen();
    }

    /// Stops the timer, tries to send the queue for a moment, keeps what is left and forgets the
    /// device key. A sign-in still waiting for the browser is given up first.
    pub fn sign_out(self: &Rc<Self>) -> LocalFuture<CommandResult> {
        self.give_up_sign_in();
        let this = self.clone();
        let done =
            self.queue_sign_out(async move { if this.account.signed_in.get() { this.end_session(true).await } else { Ok(()) } });
        Box::pin(async move { Ok(done.await?) })
    }

    /* ---------- the timer ---------- */

    /// Starts the timer (switches while running). Refused with a notice while the company can't
    /// track or a sign-in or sign-out runs; an error while signed out.
    pub fn start_timer(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) -> LocalFuture<CommandResult> {
        begin(self.clone().change_timer(timer_ops::Change::Start, project_id.to_owned(), task_id.map(str::to_owned)))
    }

    pub fn switch_to(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) -> LocalFuture<CommandResult> {
        begin(self.clone().change_timer(timer_ops::Change::Switch, project_id.to_owned(), task_id.map(str::to_owned)))
    }

    pub fn stop(self: &Rc<Self>) -> LocalFuture<CommandResult> {
        let this = self.clone();
        begin(async move {
            if !this.account.signed_in.get() {
                return Ok(());
            }
            this.stop_timer().await?;
            this.bg(this.clone().sync_then_summary());
            Ok(())
        })
    }

    pub fn resolve_idle(self: &Rc<Self>, choice: IdleResolution) -> LocalFuture<CommandResult> {
        begin(self.clone().answer_prompt(choice))
    }

    /* ---------- screenshots ---------- */

    /// Deletes one of the person's screenshots, with its 10-minute slot (online only).
    pub fn delete_screenshot(self: &Rc<Self>, id: &str) -> LocalFuture<BridgeResult> {
        begin(self.clone().do_delete_screenshot(id.to_owned()))
    }

    /// The thumbnail of one of today's screenshots as a `data:` URL.
    pub fn shot_thumb(self: &Rc<Self>, id: &str) -> LocalFuture<Option<String>> {
        begin(self.clone().fetch_thumb(id.to_owned()))
    }

    /* ---------- settings ---------- */

    pub fn set_locale(self: &Rc<Self>, locale: Locale) {
        let signed_in = self.account.signed_in.get();
        self.update_cache(|cache| {
            cache.locale = Some(locale);
            cache.locale_for = cache.user_id.clone().filter(|_| signed_in);
        });
        self.emit_view();
    }

    /// Sets the server address while signed out (development builds only); `None` is the default.
    pub fn set_server_url(self: &Rc<Self>, url: Option<&str>) -> LocalFuture<BridgeResult> {
        begin(self.clone().change_server(url.map(str::to_owned)))
    }

    pub fn open_web_dashboard(&self) {
        self.open_web();
    }

    /* ---------- permissions and notices ---------- */

    /// Reads the macOS permissions again (the app regained focus). It clears the permission notice
    /// once they are granted; it never adds one, because the notice answers a refused start.
    pub fn recheck_permissions(self: &Rc<Self>) {
        self.recheck_mac_permissions();
    }

    pub fn run_notice_action(self: &Rc<Self>, id: &str) {
        self.run_action_of(id);
    }

    pub fn dismiss_notice(self: &Rc<Self>, id: &str) {
        self.dismiss(id);
    }

    /* ---------- plumbing ---------- */

    fn now(&self) -> Ms {
        self.deps.clock.now()
    }

    fn log(&self, message: &str) {
        (self.deps.log)(message);
    }

    /// Begins work nobody waits for, except [`Tracker::settled`].
    fn bg(self: &Rc<Self>, work: impl Future<Output = ()> + 'static) {
        drop(begin_in(&self.tasks, work));
    }

    /// [`Tracker::bg`], for work that can fail.
    fn bg_try<T: 'static, E: Display + 'static>(self: &Rc<Self>, work: impl Future<Output = Result<T, E>> + 'static) {
        let this = self.clone();
        self.bg(async move {
            if let Err(e) = work.await {
                this.log(&format!("Background task failed: {e}"));
            }
        });
    }
}
