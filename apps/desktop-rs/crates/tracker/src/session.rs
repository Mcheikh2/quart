//! The outbox, timer and sync engine of the person signed in (or last signed in) here, from the
//! launch to the end of the app.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use quart_core::events::SyncEvent;
use quart_core::outbox::Outbox;
use quart_core::ports::PortError;
use quart_core::schedule::Guard;
use quart_core::time::{Ms, SECOND_MS, parse_iso};
use quart_core::timer_state::{Running, TimerState};
use quart_sync::{EngineDeps, SyncEngine};
use quart_tracking::{FileTimerStore, TimerDeps, TimerService};

use crate::Tracker;
use crate::notices::Notice;

pub(crate) const OUTBOX_FILE: &str = "outbox.json";
pub(crate) const TIMER_FILE: &str = "timer.json";

pub(crate) struct Session {
    pub outbox: Rc<Outbox>,
    pub timer: Rc<TimerService>,
    pub engine: Rc<SyncEngine>,
    /// What this session's engine reported and the tracker hasn't applied yet.
    pub events: Rc<RefCell<Vec<SyncEvent>>>,
    /// Ends when the tracker stops listening to the timer.
    listening: RefCell<Option<Guard>>,
}

impl Session {
    /// The tracker hears no more of this session's timer.
    pub fn stop_listening(&self) {
        let guard = self.listening.take();
        drop(guard);
    }
}

impl Tracker {
    pub(crate) fn session(&self) -> Option<Rc<Session>> {
        self.session.borrow().clone()
    }

    pub(crate) fn timer_state(&self) -> TimerState {
        self.session().map(|s| s.timer.state()).unwrap_or_default()
    }

    /// The running timer, while someone is signed in.
    pub(crate) fn running_timer(&self) -> Option<Running> {
        if !self.account.signed_in.get() {
            return None;
        }
        self.timer_state().running().cloned()
    }

    /// Changes waiting to be sent.
    pub(crate) fn queued(&self) -> usize {
        self.session().map_or(0, |s| s.outbox.size())
    }

    pub(crate) async fn do_start(self: Rc<Self>) -> Result<(), PortError> {
        let cache = self.load_cache().await;
        self.cache.replace(cache);
        self.load_config().await;
        let token = self.saved_key().await;
        let session = self.open_session().await?;
        self.sweep_shots().await;
        self.attach_power();
        let state = session.timer.state();
        self.was_running.set(state.is_running());
        if token.is_some() {
            self.account.signed_in.set(true);
            let me = self.cache.borrow().me.clone();
            if let Some(me) = &me {
                self.apply_me(me);
            }
            self.start_loops();
            self.recover_running();
            // Offline at launch too, the cached status says whether tracking may run.
            if me.is_some_and(|me| me.company.status.is_frozen()) {
                self.bg_try(self.clone().on_read_only());
            }
            self.bg(self.clone().after_launch());
        } else if let Some(run) = state.running() {
            // A timer left running without a key (one kept in memory only) can't go on.
            session.timer.stop(Some(self.last_alive_for(run))).await?;
        }
        self.emit_view();
        Ok(())
    }

    /// The device key of the person signed in here when the app last ended.
    async fn saved_key(&self) -> Option<String> {
        if self.cache.borrow().signed_out {
            // Its file may have been held when they signed out.
            self.delete_device_key().await;
            return None;
        }
        self.deps.tokens.load().await.unwrap_or_else(|e| {
            self.log(&format!("Could not read the device token: {e}"));
            None
        })
    }

    pub(crate) async fn open_session(self: &Rc<Self>) -> Result<Rc<Session>, PortError> {
        let deps = &self.deps;
        let outbox = Outbox::open(self.data_path(OUTBOX_FILE), deps.fs.clone(), self.now()).await?;
        if let Some(backup) = outbox.corrupt_backup() {
            self.log(&format!("The outbox could not be read; it was moved to {}", backup.display()));
            self.add_notice(Notice::OutboxCorrupt);
        }
        // The queue's own word goes before the session file's, which may have been lost.
        let owner = outbox.owner().or_else(|| self.cache.borrow().user_id.clone());
        if let Some(owner) = &owner {
            outbox.set_owner(owner);
        }
        self.cache.borrow_mut().user_id = owner;
        let me = Rc::downgrade(self);
        let timer = TimerService::new(TimerDeps {
            outbox: outbox.clone(),
            client: self.net.clone(),
            clock: deps.clock.clone(),
            store: Rc::new(FileTimerStore::new(self.data_path(TIMER_FILE), deps.fs.clone())),
            new_id: deps.new_id.clone(),
            platform: deps.platform,
            // An unanswered idle prompt says when the person left: a sleep, a crash, or walking away.
            last_alive: Some(Rc::new(move |run| me.upgrade()?.idle_since_of(&run.entry_id))),
        });
        timer.load().await?;
        let events: Rc<RefCell<Vec<SyncEvent>>> = Rc::default();
        let heard = events.clone();
        let engine = SyncEngine::new(EngineDeps {
            outbox: outbox.clone(),
            client: self.net.clone(),
            clock: deps.clock.clone(),
            fs: deps.fs.clone(),
            // Into this session's own list: a previous person's engine reports to nobody.
            on_event: Rc::new(move |event| heard.borrow_mut().push(event)),
        });
        let me = Rc::downgrade(self);
        let listening = timer.on_change(Rc::new(move |state| {
            if let Some(tracker) = me.upgrade() {
                tracker.on_timer_change(state);
            }
        }));
        let session = Rc::new(Session { outbox, timer, engine, events, listening: RefCell::new(Some(listening)) });
        self.session.replace(Some(session.clone()));
        Ok(session)
    }

    async fn after_launch(self: Rc<Self>) {
        self.clone().refresh_me().await;
        self.reconcile().await;
        self.pump_sync().await;
        self.clone().refresh_summary().await;
    }

    /// Checks the timer against the server's.
    pub(crate) async fn reconcile(&self) {
        let Some(session) = self.session() else { return };
        if let Err(e) = session.timer.reconcile().await {
            self.log(&format!("Reconcile failed: {e}"));
        }
    }

    /// At launch with a running timer: count from now, or ask about the gap since the last sign of life.
    fn recover_running(self: &Rc<Self>) {
        let Some(run) = self.running_timer() else { return };
        let now = self.now();
        let since = self.last_alive_for(&run);
        if now - since > self.idle_ms() {
            self.ask_about(since, run.entry_id, now);
        } else {
            self.apply_state(now);
        }
    }

    fn last_alive_for(&self, run: &Running) -> Ms {
        let now = self.now();
        let Some(last) = self.cache.borrow().last_alive_at.as_deref().and_then(parse_iso) else {
            return now;
        };
        let earliest = parse_iso(&run.started_at).map_or(last, |start| start + SECOND_MS);
        now.min(last.max(earliest))
    }

    /* ---------- the end ---------- */

    /// See `Tracker::shutdown`. What it meets half-way: see `account`.
    pub(crate) async fn do_shutdown(self: Rc<Self>, drain: Duration) {
        if self.account.signed_in.get()
            && !self.disposed.get()
            && let Err(e) = self.flush_and_drain(drain).await
        {
            self.log(&format!("Shutdown flush failed: {e}"));
        }
        // A sign-out isn't waited for, but it holds.
        if self.account.sign_outs.any() {
            self.forget_device_key().await;
        }
        // The last stop and selection are in the session file before the process ends.
        self.cache_writes.run(async {}).await;
        self.dispose();
    }

    async fn flush_and_drain(self: &Rc<Self>, drain: Duration) -> Result<(), PortError> {
        self.stop_timer().await?;
        self.settle_blocks(true).await;
        if !drain.is_zero() {
            self.drain(u64::try_from(drain.as_millis())?).await;
        }
        Ok(())
    }
}
