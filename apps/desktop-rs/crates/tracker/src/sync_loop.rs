//! What repeats while someone is signed in, and sending the queue: one pump at a time, each engine
//! tick's news applied before the next.

use std::cell::{Cell, RefCell};
use std::future::{Future, ready};
use std::rc::Rc;

use futures_util::FutureExt;
use futures_util::future::{Shared, join_all, select};
use quart_core::api::BLOCK_MS;
use quart_core::events::{DropReason, SyncEvent, TickResult};
use quart_core::schedule::Guard;
use quart_core::task::{LocalFuture, start};
use quart_core::time::{MINUTE_MS, Ms};
use quart_tracking::TimerError;
use tokio::sync::Notify;

use crate::Tracker;
use crate::eager::begin_in;

const TICK_MS: u64 = 1_000;
const SYNC_MS: u64 = 5_000;
const HEARTBEAT_MS: u64 = 60_000;
const SETTINGS_MS: u64 = 600_000;
/// A pump settles at most this many ops before it looks whether it was asked for again.
const MAX_OPS_PER_PUMP: usize = 50;
/// A tick this late means the machine slept (or the process froze) without a power event.
const CLOCK_JUMP_MS: Ms = MINUTE_MS;

#[derive(Default)]
pub(crate) struct SyncLoop {
    loops: RefCell<Vec<Guard>>,
    pub last_tick_at: Cell<Option<Ms>>,
    ticking: Cell<bool>,

    pumping: RefCell<Option<Shared<LocalFuture>>>,
    pump_again: Cell<bool>,

    /// How many batches of timer events are being applied.
    batching: Cell<usize>,
    /// The state was to be applied meanwhile.
    put_off: Cell<bool>,
    /// The batch of timer events being applied, until its state is final.
    batch: RefCell<Option<Shared<LocalFuture>>>,
}

impl SyncLoop {
    /// The pump running now.
    pub fn running(&self) -> Option<Shared<LocalFuture>> {
        self.pumping.borrow().clone()
    }

    pub fn batch(&self) -> Option<Shared<LocalFuture>> {
        self.batch.borrow().clone()
    }

    /// True while a batch of timer events is being applied: its end does what was put off.
    pub fn put_off(&self) -> bool {
        let batching = self.batching.get() > 0;
        if batching {
            self.put_off.set(true);
        }
        batching
    }
}

impl Tracker {
    /* ---------- loops ---------- */

    /// Runs `work` every `ms` until the guard is dropped.
    pub(crate) fn every<W: Future<Output = ()> + 'static>(self: &Rc<Self>, ms: u64, work: fn(Rc<Self>) -> W) -> Guard {
        let me = Rc::downgrade(self);
        self.deps.scheduler.every(
            ms,
            Rc::new(move || match me.upgrade() {
                Some(tracker) => begin_in(&tracker.tasks.clone(), work(tracker)),
                None => Box::pin(ready(())),
            }),
        )
    }

    pub(crate) fn start_loops(self: &Rc<Self>) {
        if !self.sync.loops.borrow().is_empty() || self.disposed.get() {
            return;
        }
        self.sync.last_tick_at.set(Some(self.now()));
        let loops = vec![
            self.every(TICK_MS, Self::tick),
            self.every(SYNC_MS, |this| {
                this.act_on_return();
                this.pump_sync()
            }),
            self.every(HEARTBEAT_MS, Self::minute_tick),
            self.every(SETTINGS_MS, Self::refresh_me),
        ];
        self.sync.loops.replace(loops);
    }

    pub(crate) fn stop_loops(&self) {
        let loops = self.sync.loops.take();
        drop(loops);
        self.stop_sensing();
    }

    async fn tick(self: Rc<Self>) {
        if self.sync.ticking.get() || self.disposed.get() {
            return;
        }
        self.sync.ticking.set(true);
        let now = self.now();
        let last = self.sync.last_tick_at.replace(Some(now));
        if let Some(last) = last.filter(|last| self.power.suspended_at.get().is_none() && now - last > CLOCK_JUMP_MS) {
            self.on_suspend(last);
            self.on_resume(now);
        }
        if self.sensing.is_on() {
            self.enter_block(now);
            if let Some(idle_since) = self.idle_since(now) {
                self.open_prompt(idle_since, now);
            }
        }
        self.sensing.forget_input_before(now - BLOCK_MS);
        self.maybe_capture(now);
        self.settle_blocks(false).await;
        self.sync.ticking.set(false);
    }

    async fn minute_tick(self: Rc<Self>) {
        let Some(session) = self.session().filter(|_| self.account.signed_in.get()) else {
            return;
        };
        let epoch = self.account.epoch.get();
        if session.timer.state().is_running() && self.power.suspended_at.get().is_none() {
            self.mark_alive(self.prompt().map_or_else(|| self.now(), |p| p.idle_since));
            match session.timer.heartbeat().await {
                Ok(()) => {}
                Err(TimerError::Client(e)) => self.on_request_error(&e, "Heartbeat failed", epoch),
                Err(e) => self.log(&format!("Heartbeat failed: {e}")),
            }
            if epoch != self.account.epoch.get() {
                return;
            }
            // Starting a timer elsewhere stops this one: learnt within a minute, not at the next
            // refused block. One GET while a timer runs here and the server answers.
            if self.reach.online.get()
                && let Err(e) = session.timer.reconcile().await
            {
                self.log(&format!("Reconcile failed: {e}"));
            }
            if epoch != self.account.epoch.get() {
                return;
            }
        }
        self.clone().refresh_summary().await;
    }

    /* ---------- sending ---------- */

    /// Settles queued ops while the engine makes progress. Called while a pump runs, it gives that
    /// one, which then looks once more.
    pub(crate) fn pump_sync(self: &Rc<Self>) -> LocalFuture {
        if !self.may_pump() {
            return Box::pin(ready(()));
        }
        if let Some(running) = self.sync.running() {
            self.sync.pump_again.set(true);
            return Box::pin(running);
        }
        let this = self.clone();
        // Begins at the next turn, so it is known as the running one before it can end.
        let pump = self.tasks.start(async move {
            this.pump().await;
            this.sync.pumping.take();
            this.mark_synced();
            this.emit_view();
        });
        let pump = pump.shared();
        self.sync.pumping.replace(Some(pump.clone()));
        Box::pin(pump)
    }

    fn may_pump(&self) -> bool {
        self.account.signed_in.get() && !self.disposed.get() && self.session().is_some()
    }

    async fn pump(self: &Rc<Self>) {
        loop {
            self.sync.pump_again.set(false);
            for _ in 0..MAX_OPS_PER_PUMP {
                let Some(session) = self.session().filter(|_| self.may_pump()) else {
                    return;
                };
                let epoch = self.account.epoch.get();
                let result = session.engine.tick().await.unwrap_or_else(|e| {
                    self.log(&format!("Sync failed: {e}"));
                    TickResult::Backoff
                });
                self.apply_sync_events(epoch).await;
                if result != TickResult::Progress {
                    break;
                }
            }
            if !self.sync.pump_again.get() {
                return;
            }
        }
    }

    /// Sends what waits, for at most `ms`.
    pub(crate) async fn drain(self: &Rc<Self>, ms: u64) {
        if let Some(session) = self.session() {
            session.engine.wake();
        }
        self.wait_at_most(self.pump_sync(), ms).await;
    }

    /// `work` goes on when the time is up: only the wait ends.
    async fn wait_at_most(&self, work: LocalFuture, ms: u64) {
        let time_up = Rc::new(Notify::new());
        let ring = time_up.clone();
        let _alarm = self.deps.scheduler.every(
            ms,
            Rc::new(move || {
                ring.notify_one();
                Box::pin(ready(()))
            }),
        );
        select(work, Box::pin(time_up.notified())).await;
    }

    /// Applies what one engine tick reported. Timer events go to the timer as one batch (the
    /// passing "stopped" between them is never acted on); the rest run after, outside the pump. A
    /// sign-out or read-only answer to a tick sent under a previous session (`epoch`) is ignored.
    async fn apply_sync_events(self: &Rc<Self>, epoch: u64) {
        let Some(session) = self.session() else { return };
        let events = session.events.take();
        if events.is_empty() {
            return;
        }
        self.sync.batching.set(self.sync.batching.get() + 1);
        let for_timer = |e: &&SyncEvent| matches!(e, SyncEvent::EntryReconciled { .. } | SyncEvent::RunningAdopted { .. });
        // All asked for now, in order: the timer applies them one after the other.
        let applied: Vec<_> = events.iter().filter(for_timer).map(|e| session.timer.on_sync_event(e)).collect();
        let this = self.clone();
        let batch = start(async move {
            for result in join_all(applied).await {
                if let Err(e) = result {
                    this.log(&format!("The timer could not apply a sync event: {e}"));
                }
            }
            this.sync.batching.set(this.sync.batching.get() - 1);
            if this.sync.batching.get() == 0 && this.sync.put_off.take() {
                this.apply_state(this.now());
            }
            // A stop, a discard or a "discard and continue" waits for this (`timer_after_batch`).
            this.sync.batch.take();
        });
        let batch = batch.shared();
        self.sync.batch.replace(Some(batch.clone()));
        batch.await;

        let current = epoch == self.account.epoch.get();
        for event in events {
            match event {
                // A picture the company has no use for: nothing for the person to check.
                SyncEvent::Dropped { reason: DropReason::ScreenshotLimit | DropReason::ScreenshotsDisabled, .. } => {}
                SyncEvent::Dropped { count, .. } => self.add_dropped(count),
                SyncEvent::CompanyReadOnly if current => self.bg_try(self.clone().on_read_only()),
                SyncEvent::SignedOut if current => self.bg_try(self.clone().on_signed_out_by_server(epoch)),
                _ => {}
            }
        }
        self.emit_view();
    }
}
