//! A timer on a clock, a disk and a server the test moves.

use std::cell::{Cell, RefCell};
use std::io;
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::api::{EntryDto, EntrySource, EntryUpsert, Platform, RunningEntryResponse};
use quart_core::events::SyncEvent;
use quart_core::outbox::{OpPayload, Outbox, OutboxOp};
use quart_core::testing::{FakeApi, FakeTime, MemFs};
use quart_core::time::{Ms, parse_iso};
use quart_core::timer_state::{OtherDevice, Running, StopRef, Stopped, TimerState};
use quart_tracking::{TimerDeps, TimerService, TimerStore};

pub const E1: &str = "11111111-1111-4111-8111-111111111111";
pub const E2: &str = "22222222-2222-4222-8222-222222222222";
pub const E3: &str = "33333333-3333-4333-8333-333333333333";
pub const P1: &str = "44444444-4444-4444-8444-444444444444";
pub const P2: &str = "55555555-5555-4555-8555-555555555555";

/// `on("09:30")`, `on("09:30:01")`: that time of the day everything happens on.
pub fn on(time: &str) -> String {
    let seconds = if time.len() == 5 { ":00" } else { "" };
    format!("2026-11-08T{time}{seconds}.000Z")
}

pub fn ms(time: &str) -> Ms {
    parse_iso(&on(time)).unwrap()
}

/// A desktop entry of `P1`, running since 09:00.
pub fn dto(id: &str) -> EntryDto {
    EntryDto {
        id: id.into(),
        project_id: P1.into(),
        task_id: None,
        started_at: on("09:00"),
        ended_at: None,
        source: EntrySource::Desktop,
        work_day: "2026-11-08".into(),
    }
}

pub fn started(id: &str, time: &str) -> EntryDto {
    EntryDto { started_at: on(time), ..dto(id) }
}

pub fn ended(id: &str, time: &str) -> EntryDto {
    EntryDto { ended_at: Some(on(time)), ..dto(id) }
}

pub fn by_extension(entry: EntryDto) -> EntryDto {
    EntryDto { source: EntrySource::Extension, ..entry }
}

pub fn answer(entry: Option<EntryDto>) -> RunningEntryResponse {
    RunningEntryResponse { entry }
}

/// The change that starts (no end) or stops an entry of `P1` started at 09:00.
pub fn body(end: Option<&str>) -> EntryUpsert {
    EntryUpsert { ended_at: end.map(on), ..dto(E1).to_upsert() }
}

pub fn running(entry_id: &str, project_id: &str, started_at: &str) -> TimerState {
    TimerState::Running(Running {
        entry_id: entry_id.into(),
        project_id: project_id.into(),
        task_id: None,
        started_at: on(started_at),
    })
}

/// `E1` of `P1`, running since 09:00.
pub fn e1_running() -> TimerState {
    running(E1, P1, "09:00")
}

pub fn stop_of(entry_id: &str, time: &str) -> StopRef {
    StopRef { entry_id: entry_id.into(), at: on(time), project_id: P1.into(), task_id: None, reissued: false }
}

pub fn stopped() -> TimerState {
    TimerState::default()
}

/// Stopped by the person: the stop is kept.
pub fn stopped_by(stop: StopRef) -> TimerState {
    TimerState::Stopped(Stopped { pending_stop: Some(stop), ..Stopped::default() })
}

pub fn stopped_with(other_device: OtherDevice) -> TimerState {
    TimerState::Stopped(Stopped { other_device: Some(other_device), ..Stopped::default() })
}

/// The engine's event about `E1`: the server's running entry, and `E1` as the server stores it.
pub fn adopted(entry: Option<EntryDto>, stale_entry: Option<EntryDto>) -> SyncEvent {
    SyncEvent::RunningAdopted { stale_entry_id: E1.into(), entry, stale_entry }
}

pub fn reconciled(entry: EntryDto) -> SyncEvent {
    SyncEvent::EntryReconciled { entry }
}

/// The timer's state "on the disk": what it loads, and everything it saved.
pub struct Store {
    pub initial: TimerState,
    pub saved: Rc<RefCell<Vec<TimerState>>>,
    pub full: bool,
}

#[async_trait(?Send)]
impl TimerStore for Store {
    async fn load(&self) -> io::Result<TimerState> {
        Ok(self.initial.clone())
    }

    async fn save(&self, state: &TimerState) -> io::Result<()> {
        if self.full {
            return Err(io::Error::other("disk full"));
        }
        self.saved.borrow_mut().push(state.clone());
        Ok(())
    }
}

/// An entry change in the queue.
pub type Queued = (String, EntryUpsert);

pub struct World {
    pub outbox: Rc<Outbox>,
    pub time: FakeTime,
    pub client: Rc<FakeApi>,
    /// Every state saved, by any timer of this world.
    pub saved: Rc<RefCell<Vec<TimerState>>>,
    /// When the tracker last saw the person on the running entry (an unanswered idle prompt), if
    /// earlier than now.
    pub last_seen: Rc<Cell<Option<Ms>>>,
    ids: Rc<Cell<usize>>,
}

impl World {
    /// It is 09:00.
    pub async fn new() -> Self {
        Self {
            outbox: Outbox::open("outbox.json", MemFs::new(), 0).await.unwrap(),
            time: FakeTime::new(ms("09:00")),
            client: Rc::default(),
            saved: Rc::default(),
            last_seen: Rc::default(),
            ids: Rc::default(),
        }
    }

    /// A timer that has loaded `state`.
    pub async fn timer(&self, state: TimerState) -> Rc<TimerService> {
        self.timer_on(Store { initial: state, saved: self.saved.clone(), full: false }).await
    }

    /// The app starts again: a new timer on what the previous one last saved.
    pub async fn restarted(&self) -> Rc<TimerService> {
        self.timer(self.last_saved()).await
    }

    pub async fn timer_on(&self, store: Store) -> Rc<TimerService> {
        let (ids, last_seen) = (self.ids.clone(), self.last_seen.clone());
        let timer = TimerService::new(TimerDeps {
            outbox: self.outbox.clone(),
            client: self.client.clone(),
            clock: Rc::new(self.time.clone()),
            store: Rc::new(store),
            new_id: Rc::new(move || [E1, E2, E3][ids.replace(ids.get() + 1)].into()),
            platform: Platform::Windows,
            last_alive: Some(Rc::new(move |_| last_seen.get())),
        });
        timer.load().await.unwrap();
        timer
    }

    pub fn at(&self, time: &str) {
        self.time.set(ms(time));
    }

    pub fn last_saved(&self) -> TimerState {
        self.saved.borrow().last().cloned().expect("a saved state")
    }

    pub async fn queue(&self, entry_id: &str, body: EntryUpsert) {
        self.outbox.enqueue(OutboxOp::entry(entry_id, body)).await.unwrap();
    }

    /// The entry changes queued, oldest first.
    pub fn queued(&self) -> Vec<Queued> {
        let entry = |op: &OutboxOp| match &op.payload {
            OpPayload::Entry { entry_id, body } => Some((entry_id.clone(), body.clone())),
            _ => None,
        };
        self.outbox.list().iter().filter_map(entry).collect()
    }

    pub fn last_queued(&self) -> Queued {
        self.queued().pop().expect("a queued change")
    }

    /// The last change queued is the stop of `entry_id` at `time`.
    pub fn assert_last_stop(&self, entry_id: &str, time: &str) {
        let (id, body) = self.last_queued();
        assert_eq!((id.as_str(), body.ended_at), (entry_id, Some(on(time))));
    }

    /// The ends of the queued changes.
    pub fn ends(&self) -> Vec<Option<String>> {
        self.queued().into_iter().map(|(_, body)| body.ended_at).collect()
    }

    pub fn server_runs(&self, entry: Option<EntryDto>) {
        self.client.running.answer(move |()| Ok(answer(entry.clone())));
    }

    pub fn server_stores(&self, entry: EntryDto) {
        self.client.get_entry.answer(move |_| Ok(entry.clone()));
    }
}

pub fn entry_of(state: &TimerState) -> &str {
    &state.running().expect("running").entry_id
}

pub fn stop_in(state: &TimerState) -> &StopRef {
    state.stopped().and_then(|s| s.pending_stop.as_ref()).expect("a stop")
}

pub fn other_device(state: &TimerState) -> Option<OtherDevice> {
    state.stopped().and_then(|s| s.other_device)
}

/// Notes every state `timer` tells of.
pub fn listen(timer: &TimerService) -> (Rc<RefCell<Vec<TimerState>>>, quart_core::schedule::Guard) {
    let seen: Rc<RefCell<Vec<TimerState>>> = Rc::default();
    let note = seen.clone();
    let guard = timer.on_change(Rc::new(move |state| note.borrow_mut().push(state.clone())));
    (seen, guard)
}
