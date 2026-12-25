//! Owns "what is this device tracking".

mod listeners;
mod queued;
mod recent;
mod tail;

use std::cell::{Cell, RefCell};
use std::io;
use std::rc::Rc;

use quart_core::api::{EntryDto, EntrySource, EntryUpsert, Platform};
use quart_core::errors::ClientError;
use quart_core::events::SyncEvent;
use quart_core::ids::{id_key, same_id};
use quart_core::outbox::{Outbox, OutboxError, OutboxOp};
use quart_core::ports::{NewId, QuartApi};
use quart_core::schedule::Guard;
use quart_core::task::{LocalFuture, Serial, start};
use quart_core::time::{Clock, MINUTE_MS, Ms, SECOND_MS, iso, parse_iso};
use quart_core::timer_state::{OtherDevice, Running, StopRef, Stopped, TimerState};

use crate::timer_store::TimerStore;
use listeners::Listeners;
use queued::{implied_state, queued_ids};
use recent::Recent;
pub use tail::is_own_tail;
use tail::may_be_tail;

/// When the person was last seen working on the running entry, if earlier than now: the start of
/// an idle prompt nobody answered. `None` when this device tracked until now.
pub type LastAlive = Rc<dyn Fn(&Running) -> Option<Ms>>;

pub struct TimerDeps {
    pub outbox: Rc<Outbox>,
    pub client: Rc<dyn QuartApi>,
    pub clock: Rc<dyn Clock>,
    pub store: Rc<dyn TimerStore>,
    pub new_id: NewId,
    pub platform: Platform,
    pub last_alive: Option<LastAlive>,
}

#[derive(Debug, thiserror::Error)]
pub enum TimerError {
    /// The change was not queued: nothing changed.
    #[error(transparent)]
    Outbox(#[from] OutboxError),
    /// `timer.json` could not be read (`load`), or not written: the change is then queued and in
    /// memory all the same, and the next `load` repairs the file from the queue.
    #[error("the timer's state file: {0}")]
    Store(#[from] io::Error),
    /// A heartbeat the server refused.
    #[error(transparent)]
    Client(#[from] ClientError),
}

pub type TimerResult = Result<TimerState, TimerError>;

/// Every change goes to the durable outbox first (one atomic write for a switch), then the state
/// is saved, then the listeners are told. The sync engine sends the outbox; the tracker wakes it
/// and calls `reconcile` at launch and when the network returns, `heartbeat` every minute, and
/// hands over the engine's events.
///
/// Every call takes its instant when it is made, not when its future is first polled, and runs to
/// its end even if nobody waits for it. Changes are made one at a time, but never while waiting for
/// the network: `reconcile` asks outside of the queue of changes and applies the answer only if
/// nothing changed meanwhile.
pub struct TimerService {
    deps: TimerDeps,
    current: RefCell<TimerState>,
    /// Counts the changes of `current`.
    changed: Cell<u64>,
    turns: Serial,
    listeners: Listeners,
    /// Entries the person stopped in this session, for a re-issued stop.
    stops: RefCell<Recent<StopRef>>,
    /// The latest end this device gave an entry.
    last_end: Cell<Option<Ms>>,
    /// Running entries the server answered closed: a `RunningAdopted` follows.
    closed_remotely: RefCell<Recent<Running>>,
    detached: Cell<bool>,
}

/// What `reconcile` learned from the server.
struct ServerView {
    running: Option<EntryDto>,
    /// The entry the local state refers to, as stored, when the decision needed it.
    stale: Option<EntryDto>,
    /// It was needed and could not be read.
    stale_unknown: bool,
    /// The server closed the entry running here.
    closed: bool,
}

/// A re-issued stop, or the one the loop guard held back.
struct Reissue {
    stop: StopRef,
    blocked: bool,
}

impl TimerService {
    pub fn new(deps: TimerDeps) -> Rc<Self> {
        Rc::new(Self {
            deps,
            current: RefCell::default(),
            changed: Cell::new(0),
            turns: Serial::default(),
            listeners: Listeners::default(),
            stops: RefCell::default(),
            last_end: Cell::default(),
            closed_remotely: RefCell::default(),
            detached: Cell::new(false),
        })
    }

    /// The session this service belongs to is over (another person signed in): from now on it
    /// changes neither its state, nor the state file (now the next person's), and tells nobody,
    /// whatever answer still arrives.
    pub fn detach(&self) {
        self.detached.set(true);
        self.listeners.clear();
    }

    /// Reads the saved state and reconciles it with the queued entry ops. Call it once before use.
    pub fn load(self: &Rc<Self>) -> LocalFuture<TimerResult> {
        let this = self.clone();
        start(async move {
            let saved = this.deps.store.load().await?;
            let implied = implied_state(&this.deps.outbox.list(), &saved);
            let repair = implied.is_some();
            let state = implied.unwrap_or(saved);
            this.assign(&state);
            if repair {
                // Not saved: the next launch reads the same from the outbox.
                let _ = this.deps.store.save(&state).await;
            }
            Ok(state)
        })
    }

    pub fn state(&self) -> TimerState {
        self.current.borrow().clone()
    }

    /// Tells `listener` of each change until the guard is dropped.
    pub fn on_change(&self, listener: Rc<dyn Fn(&TimerState)>) -> Guard {
        self.listeners.add(listener)
    }

    /// Starts tracking; while running this is `switch_to`.
    pub fn start(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) -> LocalFuture<TimerResult> {
        let pressed = self.deps.clock.now();
        let (project_id, task_id) = (project_id.to_owned(), task_id.map(str::to_owned));
        let this = self.clone();
        self.turns.run(async move { this.begin(project_id, task_id, pressed).await })
    }

    /// Stops at `at` (default: the moment of the call), at least a second after the start. Already
    /// stopped: nothing is queued. The server ends an entry at 24 hours at most.
    pub fn stop(self: &Rc<Self>, at: Option<Ms>) -> LocalFuture<TimerResult> {
        let pressed = at.unwrap_or_else(|| self.deps.clock.now());
        let this = self.clone();
        self.turns.run(async move {
            let run = match this.state() {
                TimerState::Running(run) => run,
                stopped => return Ok(stopped),
            };
            let stop = this.queue_stop(&run, iso(end_of(&run, pressed))).await?;
            this.set(stopped_at(stop)).await
        })
    }

    /// Closes the running entry and opens a new one at the same instant.
    pub fn switch_to(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) -> LocalFuture<TimerResult> {
        self.start(project_id, task_id)
    }

    /// Compares the local state with the server's. A network or unexpected error keeps the local
    /// state. An entry running elsewhere stops the local timer with `other_device`; this device's
    /// own tail of an entry ([`is_own_tail`]) is adopted, or stopped again if the person had
    /// stopped; a local entry closed elsewhere stops it plainly. Entries with changes still queued
    /// are left to the sync engine, whose events settle them.
    pub fn reconcile(self: &Rc<Self>) -> LocalFuture<TimerResult> {
        let (before, state) = (self.changed.get(), self.state());
        let queued = queued_ids(&self.deps.outbox.list());
        let is_queued = move |id: &str| queued.contains(&id_key(id));
        let this = self.clone();
        start(async move {
            let Ok(server) = this.ask_server(&state, &is_queued).await else {
                return Ok(this.state());
            };
            let service = this.clone();
            this.turns
                .run(async move {
                    if service.changed.get() != before {
                        return Ok(service.state());
                    }
                    match state {
                        TimerState::Running(run) => service.reconcile_running(run, server, is_queued).await,
                        TimerState::Stopped(stopped) => service.reconcile_stopped(stopped, server, is_queued).await,
                    }
                })
                .await
        })
    }

    /// Tells the server the timer runs; being offline is fine.
    pub fn heartbeat(self: &Rc<Self>) -> LocalFuture<Result<(), TimerError>> {
        if !self.current.borrow().is_running() {
            return Box::pin(std::future::ready(Ok(())));
        }
        let this = self.clone();
        start(async move {
            match this.deps.client.heartbeat(this.deps.platform).await {
                Err(e) if !e.is_network() => Err(e.into()),
                _ => Ok(()),
            }
        })
    }

    /// Applies what the sync engine found out. A refused entry change arrives as `EntryReconciled`
    /// then `RunningAdopted`; neither one alone is final.
    pub fn on_sync_event(self: &Rc<Self>, event: &SyncEvent) -> LocalFuture<Result<(), TimerError>> {
        let (this, event) = (self.clone(), event.clone());
        self.turns.run(async move {
            match event {
                SyncEvent::EntryReconciled { entry } => this.entry_reconciled(entry).await,
                SyncEvent::RunningAdopted { stale_entry_id, entry, stale_entry } => {
                    this.running_adopted(&stale_entry_id, entry, stale_entry).await
                }
                SyncEvent::SignedOut | SyncEvent::CompanyReadOnly | SyncEvent::Dropped { .. } => Ok(()),
            }
        })
    }

    async fn begin(&self, project_id: String, task_id: Option<String>, pressed: Ms) -> TimerResult {
        let old = self.state().running().cloned();
        let at = iso(old.as_ref().map_or_else(|| self.after_last_end(pressed), |run| end_of(run, pressed)));
        let next = Running { entry_id: (self.deps.new_id)(), project_id, task_id, started_at: at.clone() };
        let mut ops: Vec<OutboxOp> = old.iter().map(|run| entry_op(run, Some(&at))).collect();
        ops.push(entry_op(&next, None));
        // One atomic write: a crash can't leave the close without the open.
        self.deps.outbox.edit(move |queue| [queue, &ops].concat(), &[]).await?;
        if let Some(old) = old {
            self.remember(&stop_of(&old, at));
        }
        self.set(TimerState::Running(next)).await
    }

    /// The first part of `reconcile`, outside of the queue of changes. An error means that nothing
    /// was learned.
    async fn ask_server(&self, state: &TimerState, is_queued: &impl Fn(&str) -> bool) -> Result<ServerView, ClientError> {
        let client = &self.deps.client;
        let running = client.running().await?.entry;
        let mut view = ServerView { running, stale: None, stale_unknown: false, closed: false };
        let run = state.running();
        let away = run.is_some_and(|run| self.last_seen(run).is_some());

        let Some(server) = &view.running else {
            if let Some(run) = run.filter(|run| !is_queued(&run.entry_id)) {
                match client.get_entry(&run.entry_id).await {
                    Ok(stored) => {
                        view.closed = stored.ended_at.is_some();
                        view.stale = Some(stored);
                    }
                    // A network error, 404 (not sent yet), 409 overlap (the sync engine resolves it): keep.
                    Err(e) => view.closed = e.is(409, "entry_closed"),
                }
            }
            return Ok(view);
        };

        // The entry as stored tells whether the server runs its split tail, and bounds a stop at the
        // instant the person left.
        let known = match state {
            TimerState::Running(run) => Some((&run.entry_id, &run.project_id, &run.task_id)),
            TimerState::Stopped(s) => s.pending_stop.as_ref().map(|stop| (&stop.entry_id, &stop.project_id, &stop.task_id)),
        };
        if let Some((entry_id, project_id, task_id)) = known
            && !same_id(&server.id, entry_id)
            && !is_queued(entry_id)
            && !is_queued(&server.id)
            && (may_be_tail(server, entry_id, project_id, task_id.as_deref()) || away)
        {
            match client.get_entry(entry_id).await {
                Ok(stored) => view.stale = Some(stored),
                // Not stored: nothing is its tail. Anything else: decided at the next reconcile.
                Err(e) => view.stale_unknown = e.status() != Some(404),
            }
        }
        Ok(view)
    }

    async fn reconcile_running(&self, run: Running, server: ServerView, is_queued: impl Fn(&str) -> bool) -> TimerResult {
        let ServerView { running, stale, stale_unknown, closed } = server;
        let Some(entry) = running else {
            if !closed {
                return Ok(TimerState::Running(run));
            }
            let pending_stop = self.stop_at_last_sign(&run, stale.as_ref()).await?;
            return self.set(TimerState::Stopped(Stopped { pending_stop, ..Stopped::default() })).await;
        };
        if same_id(&entry.id, &run.entry_id) || is_queued(&run.entry_id) {
            return Ok(TimerState::Running(run));
        }
        if is_own_tail(&entry, &run.entry_id, None, stale.as_ref()) {
            return self.set(running_entry(entry)).await;
        }
        if stale_unknown {
            return Ok(TimerState::Running(run));
        }
        self.stopped_here(&run, stale.as_ref()).await
    }

    async fn reconcile_stopped(&self, now: Stopped, server: ServerView, is_queued: impl Fn(&str) -> bool) -> TimerResult {
        let pending_queued = now.pending_stop.as_ref().is_some_and(|stop| is_queued(&stop.entry_id));
        let Some(entry) = server.running else {
            // Nothing runs on the server: `other_device` is over, and so is a stop that was sent.
            let pending_stop = now.pending_stop.clone().filter(|_| pending_queued);
            if now.other_device.is_none() && pending_stop == now.pending_stop {
                return Ok(TimerState::Stopped(now));
            }
            return self.set(TimerState::Stopped(Stopped { pending_stop, ..Stopped::default() })).await;
        };
        if pending_queued || is_queued(&entry.id) {
            return Ok(TimerState::Stopped(now));
        }
        if let Some(stop) = &now.pending_stop
            && is_own_tail(&entry, &stop.entry_id, Some(&stop.at), server.stale.as_ref())
        {
            let again = self.reissue(&entry, stop).await?;
            return if again.blocked && now.stop_rejected { Ok(TimerState::Stopped(now)) } else { self.set(again.state()).await };
        }
        if now.other_device.is_some() || server.stale_unknown {
            return Ok(TimerState::Stopped(now));
        }
        let elsewhere = Stopped { other_device: Some(OtherDevice::Elsewhere), stop_rejected: false, ..now };
        self.set(TimerState::Stopped(elsewhere)).await
    }

    async fn entry_reconciled(&self, entry: EntryDto) -> Result<(), TimerError> {
        let TimerState::Running(run) = self.state() else { return Ok(()) };
        if entry.ended_at.is_none() || !same_id(&entry.id, &run.entry_id) {
            return Ok(());
        }
        // Closed elsewhere. The adoption that follows needs to know it was the running entry.
        self.closed_remotely.borrow_mut().note(run.entry_id.clone(), run);
        self.set(TimerState::default()).await?;
        Ok(())
    }

    async fn running_adopted(&self, stale_id: &str, entry: Option<EntryDto>, stale: Option<EntryDto>) -> Result<(), TimerError> {
        let state = self.state();
        let ran_here = state.running().filter(|run| same_id(&run.entry_id, stale_id)).cloned();
        let ran_here = ran_here.or_else(|| self.closed_remotely.borrow().get(stale_id));
        if let Some(run) = ran_here {
            self.closed_remotely.borrow_mut().forget(stale_id);
            match entry.filter(|x| is_own_tail(x, &run.entry_id, None, stale.as_ref())) {
                Some(tail) => self.set(running_entry(tail)).await?,
                None => self.stopped_here(&run, stale.as_ref()).await?,
            };
            return Ok(());
        }

        // The person stopped, but the stop of a trimmed or split entry was dropped: the server's
        // tail of it runs on. Close it, at the instant the person stopped.
        let pending = state.stopped().and_then(|s| s.pending_stop.clone()).filter(|stop| same_id(&stop.entry_id, stale_id));
        let Some(stop) = self.stops.borrow().get(stale_id).or(pending) else { return Ok(()) };
        let runs_it = |x: &EntryDto| state.running().is_some_and(|run| same_id(&run.entry_id, &x.id));
        let tail = entry.as_ref().filter(|x| !runs_it(x) && is_own_tail(x, &stop.entry_id, Some(&stop.at), stale.as_ref()));
        if let Some(tail) = tail {
            let again = self.reissue(tail, &stop).await?;
            if state.stopped().is_some_and(|now| !(again.blocked && now.stop_rejected)) {
                self.set(again.state()).await?;
            }
        } else if !state.is_running() {
            // The person had stopped this timer; another device runs one now, or nothing does.
            let other_device = entry.map(|_| OtherDevice::Elsewhere);
            self.set(TimerState::Stopped(Stopped { other_device, ..Stopped::default() })).await?;
        }
        Ok(())
    }

    /// Another device's timer took over from the entry running here.
    async fn stopped_here(&self, run: &Running, stored: Option<&EntryDto>) -> TimerResult {
        let pending_stop = self.stop_at_last_sign(run, stored).await?;
        let other_device = Some(OtherDevice::StoppedHere);
        self.set(TimerState::Stopped(Stopped { other_device, pending_stop, ..Stopped::default() })).await
    }

    /// The entry running here was closed on the server (the person started a timer on another
    /// device, or the company's status changed) while nobody was here. If the person was last seen
    /// earlier than where the server closed it, this device's stop at that instant shortens it: the
    /// server takes one earlier stop of an entry it closed. Never later than the stored end (the
    /// server would refuse it), never before the start + 1 s.
    async fn stop_at_last_sign(&self, run: &Running, stored: Option<&EntryDto>) -> Result<Option<StopRef>, TimerError> {
        let Some(seen) = self.last_seen(run) else { return Ok(None) };
        let Some(end) = stored.filter(|e| same_id(&e.id, &run.entry_id)).and_then(|e| e.ended_at.as_deref()) else {
            return Ok(None);
        };
        let Some(floor) = earliest_stop(&run.started_at) else { return Ok(None) };
        let at = seen.max(floor);
        if parse_iso(end).is_some_and(|end| at >= end) {
            return Ok(None);
        }
        self.queue_stop(run, iso(at)).await.map(Some)
    }

    /// Queues the stop of the server's tail of an entry, at the instant the person stopped that
    /// entry (at least 1 s after the tail's start).
    async fn reissue(&self, tail: &EntryDto, stop: &StopRef) -> Result<Reissue, TimerError> {
        let at = parse_iso(&stop.at).max(earliest_stop(&tail.started_at)).map_or_else(|| stop.at.clone(), iso);
        // The same stop was just re-issued and came back: it isn't sent again, or it would loop.
        if stop.reissued && same_id(&stop.entry_id, &tail.id) && stop.at == at {
            return Ok(Reissue { stop: stop.clone(), blocked: true });
        }
        let body = EntryUpsert { ended_at: Some(at.clone()), source: EntrySource::Desktop, ..tail.to_upsert() };
        self.deps.outbox.enqueue(OutboxOp::entry(&tail.id, body)).await?;
        let moved = StopRef {
            entry_id: tail.id.clone(),
            at,
            project_id: tail.project_id.clone(),
            task_id: tail.task_id.clone(),
            reissued: true,
        };
        self.remember(&moved);
        Ok(Reissue { stop: moved, blocked: false })
    }

    /// Queues the stop of `run` and remembers it.
    async fn queue_stop(&self, run: &Running, at: String) -> Result<StopRef, TimerError> {
        self.deps.outbox.enqueue(entry_op(run, Some(&at))).await?;
        let stop = stop_of(run, at);
        self.remember(&stop);
        Ok(stop)
    }

    fn remember(&self, stop: &StopRef) {
        self.stops.borrow_mut().note(stop.entry_id.clone(), stop.clone());
        // `None` comes before any instant.
        self.last_end.set(self.last_end.get().max(parse_iso(&stop.at)));
    }

    /// `pressed`, or the end of the last entry when that is a moment ahead (`end_of`): the server
    /// refuses an entry that starts inside another. An end further ahead is a clock set back since.
    fn after_last_end(&self, pressed: Ms) -> Ms {
        self.last_end.get().filter(|end| (pressed..pressed + MINUTE_MS).contains(end)).unwrap_or(pressed)
    }

    fn last_seen(&self, run: &Running) -> Option<Ms> {
        self.deps.last_alive.as_ref().and_then(|last_alive| last_alive(run))
    }

    /// Assign, save, tell. If the save fails the state in memory still follows the outbox (the op is
    /// in it already) and the listeners hear it, then the error is returned.
    async fn set(&self, state: TimerState) -> TimerResult {
        if self.detached.get() {
            return Ok(state);
        }
        self.assign(&state);
        let saved = self.deps.store.save(&state).await;
        self.listeners.tell(&state);
        saved?;
        Ok(state)
    }

    fn assign(&self, state: &TimerState) {
        self.current.replace(state.clone());
        self.changed.set(self.changed.get() + 1);
    }
}

impl Reissue {
    /// The state after it. When the loop guard held the stop back, the person is told.
    fn state(self) -> TimerState {
        TimerState::Stopped(Stopped { pending_stop: Some(self.stop), stop_rejected: self.blocked, other_device: None })
    }
}

/// An entry lasts at least a second. `None` when its start can't be read.
fn earliest_stop(started_at: &str) -> Option<Ms> {
    parse_iso(started_at).map(|start| start + SECOND_MS)
}

/// When `run` ends if the person stops or switches at `pressed`. The server refuses an entry without
/// a positive length, and quick switches push a start up to a second ahead each.
fn end_of(run: &Running, pressed: Ms) -> Ms {
    earliest_stop(&run.started_at).map_or(pressed, |earliest| pressed.max(earliest))
}

fn stopped_at(stop: StopRef) -> TimerState {
    TimerState::Stopped(Stopped { pending_stop: Some(stop), ..Stopped::default() })
}

fn stop_of(run: &Running, at: String) -> StopRef {
    StopRef {
        entry_id: run.entry_id.clone(),
        at,
        project_id: run.project_id.clone(),
        task_id: run.task_id.clone(),
        reissued: false,
    }
}

fn running_entry(entry: EntryDto) -> TimerState {
    TimerState::Running(Running {
        entry_id: entry.id,
        project_id: entry.project_id,
        task_id: entry.task_id,
        started_at: entry.started_at,
    })
}

fn entry_op(run: &Running, ended_at: Option<&str>) -> OutboxOp {
    let body = EntryUpsert {
        project_id: run.project_id.clone(),
        task_id: run.task_id.clone(),
        started_at: run.started_at.clone(),
        ended_at: ended_at.map(str::to_owned),
        source: EntrySource::Desktop,
    };
    OutboxOp::entry(&run.entry_id, body)
}
