//! What holds the window, the tray, the engine and the end of the app together
//! (`apps/desktop/src/main/index.ts`).
//!
//! Who may wait for whom: the main thread and the engine's thread never wait for each other. The
//! engine only posts to the main thread; what must wait for the main thread runs on a thread of
//! its own. The exception is the end of the Windows session, where the caller waits, for a few
//! seconds at most, because Windows ends the process as soon as it gets its answer.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, mpsc};
use std::thread;
use std::time::Duration;

use quart_core::bridge::AppView;
use quart_core::ports::PortError;
use quart_core::task::LocalFuture;
use quart_os::system::taskbar_is_dark;
use quart_tracker::CommandResult;
use tauri::async_runtime::{spawn, spawn_blocking};
use tauri::{AppHandle, Emitter};

use crate::engine::Engine;
use crate::lifecycle::{CloseBehaviour, QuitDeps, QuitFlow, close_behaviour, stop_then_quit};
use crate::tracking::{Setup, Tracking};
use crate::tray::{QuartTray, TrayEvent};
use crate::tray_menu::{TrayAction, last_project};
use crate::updater::{Updates, check_regularly};
use crate::window;

/// Every change of the view, for the page.
const VIEW_EVENT: &str = "quart:view";
/// Often enough for the minute in the tray's labels to turn on time.
const TRAY_REFRESH: Duration = Duration::from_secs(5);
/// Windows tells of a change of theme in a burst of messages: read it once they are over.
const THEME_DELAY: Duration = Duration::from_millis(300);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub struct Shell {
    app: AppHandle,
    engine: Engine<Tracking>,
    /// The last view the engine sent. Main thread, as is all of the tray.
    view: Mutex<Option<AppView>>,
    tray: Mutex<Option<QuartTray>>,
    has_tray: AtomicBool,
    /// How the app ends once the tracker runs: the timer is stopped first, whichever way.
    quitting: OnceLock<QuitFlow>,
    /// The app was asked to exit: windows may really close from now on.
    quit_requested: AtomicBool,
    session_ending: AtomicBool,
    /// Counts the setting changes, so that only the last of a burst is acted on.
    setting_changes: AtomicU64,
    opening: Mutex<()>,
    updates: Updates,
}

impl Shell {
    pub fn new(app: AppHandle, engine: Engine<Tracking>) -> Arc<Self> {
        Arc::new(Self {
            app,
            engine,
            view: Mutex::default(),
            tray: Mutex::default(),
            has_tray: AtomicBool::new(false),
            quitting: OnceLock::new(),
            quit_requested: AtomicBool::new(false),
            session_ending: AtomicBool::new(false),
            setting_changes: AtomicU64::new(0),
            opening: Mutex::default(),
            updates: Updates::default(),
        })
    }

    /// Runs `work` on the main thread, soon. Never waits.
    fn on_main(self: &Arc<Self>, work: impl FnOnce(&Arc<Self>) + Send + 'static) {
        let shell = self.clone();
        // Fails only once the app has ended.
        let _ = self.app.run_on_main_thread(move || work(&shell));
    }

    /* ---------- starting ---------- */

    /// What the engine needs of the app.
    pub fn setup(self: &Arc<Self>, data_dir: std::path::PathBuf) -> Setup {
        let (views, settings, session) = (self.clone(), self.clone(), self.clone());
        Setup {
            data_dir,
            on_view: Box::new(move |view| views.show_view(view)),
            settings_changed: Box::new(move || settings.settings_changed()),
            session_end: Box::new(move || session.session_end()),
        }
    }

    /// The tracker runs, or could not start. The window opens either way: it still needs its own
    /// controls to show its error state and be closed. Called on the engine's thread.
    pub fn started(self: &Arc<Self>, started: Result<(), PortError>, with_updates: bool) {
        let running = match started {
            Ok(()) => {
                // Set once: the engine starts once.
                let _ = self.quitting.set(self.quit_flow());
                true
            }
            Err(e) => {
                log::error!("The tracker could not start: {e}");
                false
            }
        };
        let shell = self.clone();
        let open = move || {
            if running {
                shell.start_tray();
            }
            shell.open_window();
            if with_updates {
                shell.start_updates();
            }
        };
        if let Err(e) = thread::Builder::new().name("quart-open".into()).spawn(open) {
            log::error!("The window could not be opened: {e}");
            self.app.exit(1);
        }
    }

    /// Without a tray, closing the window quits. Waits for the main thread, like the next one.
    fn start_tray(self: &Arc<Self>) {
        // Light when it can't be read, as Windows installs it.
        let dark = taskbar_is_dark().unwrap_or(false);
        let (tell, made) = mpsc::channel();
        self.on_main(move |shell| {
            let view = lock(&shell.view).clone();
            // The engine sends its first view before it says it has started.
            let Some(view) = view else { return log::error!("The tray icon could not start: no view yet") };
            let events = shell.clone();
            match QuartTray::new(&shell.app, &view, dark, move |event| events.tray_event(event)) {
                Ok(tray) => {
                    *lock(&shell.tray) = Some(tray);
                    shell.has_tray.store(true, Ordering::SeqCst);
                    let _ = tell.send(());
                }
                Err(e) => log::error!("The tray icon could not start: {e}"),
            }
        });
        if made.recv().is_err() {
            return;
        }
        let shell = self.clone();
        spawn(async move {
            while shell.has_tray.load(Ordering::SeqCst) {
                tokio::time::sleep(TRAY_REFRESH).await;
                shell.on_main(|shell| shell.refresh_tray());
            }
        });
    }

    fn open_window(&self) {
        let _one_at_a_time = lock(&self.opening);
        if window::find(&self.app).is_some() {
            return;
        }
        if let Err(e) = window::open(&self.app) {
            log::error!("The window could not be opened: {e}");
            // With a tray it can be asked for again; without one nobody could reach Quart.
            if !self.has_tray.load(Ordering::SeqCst) {
                self.app.exit(1);
            }
        }
    }

    fn start_updates(self: &Arc<Self>) {
        let shell = self.clone();
        spawn(async move {
            check_regularly(|| shell.updates.check(&shell.app), |message| log::error!("{message}")).await;
        });
    }

    /* ---------- the window ---------- */

    /// Shows the window, or makes it again. From any thread.
    pub fn show_window(self: &Arc<Self>) {
        if let Some(window) = window::find(&self.app) {
            window::show(&window);
            return;
        }
        let shell = self.clone();
        // Making a window waits for the main thread, which may be the one asking.
        if let Err(e) = thread::Builder::new().name("quart-open".into()).spawn(move || shell.open_window()) {
            log::error!("The window could not be opened: {e}");
        }
    }

    /// What the window does when it is closed, by its own button or by Windows.
    pub fn on_close(&self) -> CloseBehaviour {
        close_behaviour(self.quit_requested.load(Ordering::SeqCst), self.has_tray.load(Ordering::SeqCst))
    }

    pub fn on_focus(&self) {
        drop(self.engine.ask(|tracking| {
            tracking.tracker.recheck_permissions();
            Box::pin(std::future::ready(()))
        }));
    }

    /// A new view, on the engine's thread.
    fn show_view(self: &Arc<Self>, view: AppView) {
        self.on_main(move |shell| {
            if let Err(e) = shell.app.emit_to(window::LABEL, VIEW_EVENT, &view) {
                log::error!("The view could not be sent to the window: {e}");
            }
            *lock(&shell.view) = Some(view);
            shell.refresh_tray();
        });
    }

    /* ---------- the tray, on the main thread ---------- */

    fn refresh_tray(&self) {
        if let (Some(tray), Some(view)) = (lock(&self.tray).as_mut(), lock(&self.view).as_ref()) {
            tray.refresh(view);
        }
    }

    /// A Windows setting changed, on the system window's thread.
    fn settings_changed(self: &Arc<Self>) {
        let change = self.setting_changes.fetch_add(1, Ordering::SeqCst) + 1;
        let shell = self.clone();
        spawn(async move {
            tokio::time::sleep(THEME_DELAY).await;
            if shell.setting_changes.load(Ordering::SeqCst) != change {
                return;
            }
            // Unreadable: keep what is shown.
            let Ok(Some(dark)) = spawn_blocking(taskbar_is_dark).await else { return };
            shell.on_main(move |shell| {
                if let (Some(tray), Some(view)) = (lock(&shell.tray).as_mut(), lock(&shell.view).as_ref()) {
                    tray.set_taskbar_dark(dark, view);
                }
            });
        });
    }

    fn tray_event(self: &Arc<Self>, event: TrayEvent) {
        match event {
            TrayEvent::Clicked | TrayEvent::Chose(TrayAction::Open | TrayAction::SignIn) => self.show_window(),
            TrayEvent::Chose(TrayAction::Quit) => self.app.exit(0),
            TrayEvent::Chose(TrayAction::Stop) => self.track("stop", |tracking| tracking.tracker.stop()),
            TrayEvent::Chose(TrayAction::Start) => {
                let last = lock(&self.view).as_ref().and_then(last_project);
                if let Some(last) = last {
                    self.track("start", move |t| t.tracker.start_timer(&last.id, last.task_id.as_deref()));
                }
            }
            TrayEvent::Chose(TrayAction::StopAndQuit) => {
                let stopped = self.engine.ask(|tracking| tracking.tracker.stop());
                let app = self.app.clone();
                spawn(stop_then_quit(
                    async move { stopped.await.map_err(PortError::from)? },
                    move || app.exit(0),
                    |message| log::error!("{message}"),
                ));
            }
        }
    }

    /// A tray action: the person sees its result in the view, a failure goes to the log.
    fn track(
        &self,
        name: &'static str,
        work: impl FnOnce(&std::rc::Rc<Tracking>) -> LocalFuture<CommandResult> + Send + 'static,
    ) {
        let asked = self.engine.ask(work);
        spawn(async move {
            if let Err(e) = asked.await.map_err(PortError::from).and_then(|done| done) {
                log::error!("Tray action {name} failed: {e}");
            }
        });
    }

    /* ---------- the end ---------- */

    fn quit_flow(self: &Arc<Self>) -> QuitFlow {
        let (engine, done, app) = (self.engine.clone(), self.clone(), self.app.clone());
        QuitFlow::new(QuitDeps {
            shutdown: Box::new(move |drain| {
                let (over, wait) = mpsc::channel();
                drop(engine.ask(move |tracking| {
                    let shutdown = tracking.tracker.shutdown(drain);
                    Box::pin(async move {
                        shutdown.await;
                        let _ = over.send(());
                    })
                }));
                wait
            }),
            done: Box::new(move || {
                done.has_tray.store(false, Ordering::SeqCst);
                done.on_main(|shell| {
                    if let Some(tray) = lock(&shell.tray).take() {
                        tray.remove();
                    }
                });
            }),
            quit: Box::new(move || app.exit(0)),
            log: Box::new(|message| log::error!("{message}")),
        })
    }

    /// The app is asked to exit. True: hold it, it is asked again once the timer is stopped.
    pub fn before_exit(&self) -> bool {
        self.quit_requested.store(true, Ordering::SeqCst);
        self.quitting.get().is_some_and(QuitFlow::before_exit)
    }

    /// Windows ends the session: Quart may be gone as soon as this returns.
    fn session_end(&self) {
        self.session_ending.store(true, Ordering::SeqCst);
        if let Some(quitting) = self.quitting.get() {
            quitting.session_end();
        }
    }

    /// The last thing the app does. After an ordinary quit everything is over; otherwise Windows
    /// is ending the session and told the window first.
    pub fn on_exit(&self) {
        let ordinary = self.quit_requested.load(Ordering::SeqCst)
            && !self.session_ending.load(Ordering::SeqCst)
            && self.quitting.get().is_none_or(QuitFlow::finished);
        if ordinary {
            self.updates.install();
        } else {
            self.session_end();
        }
    }
}
