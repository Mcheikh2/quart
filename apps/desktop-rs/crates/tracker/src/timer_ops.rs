//! Starting, switching and stopping the timer, and making counting and sensing follow it.

use std::rc::Rc;

use quart_core::api::same_task;
use quart_core::bridge::Selection;
use quart_core::ids::same_id;
use quart_core::ports::PortError;
use quart_core::time::{Ms, iso};
use quart_core::timer_state::TimerState;
use quart_tracking::TimerError;

use crate::Tracker;
use crate::cache::LastStop;
use crate::eager::begin_in;
use crate::notices::Notice;
use crate::session::Session;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Change {
    Start,
    Switch,
}

impl Tracker {
    /* ---------- what the person asks for ---------- */

    pub(crate) async fn change_timer(
        self: Rc<Self>,
        change: Change,
        project_id: String,
        task_id: Option<String>,
    ) -> Result<(), PortError> {
        // Never in the middle of a sign-in or sign-out (its drain, a person switch).
        if self.account_busy() {
            self.add_notice(Notice::AccountBusy);
            return Ok(());
        }
        let session = self.session().filter(|_| self.account.signed_in.get()).ok_or("Not signed in")?;
        if self.account.read_only.get() {
            self.add_notice(self.company_notice());
            return Ok(());
        }
        // macOS: no tracking until Screen Recording and Accessibility are both granted.
        if self.permissions_missing(true) {
            return Ok(());
        }
        self.check_project(&project_id, task_id.as_deref())?;
        let this = self.clone();
        let run = begin_in(&self.timer_ops, async move {
            // Starting or switching is not an answer to an open prompt: its span is discarded first.
            if this.prompt().is_some() {
                this.discard_prompt().await?;
            }
            let changed = match change {
                Change::Start => session.timer.start(&project_id, task_id.as_deref()).await,
                Change::Switch => session.timer.switch_to(&project_id, task_id.as_deref()).await,
            };
            // Also when the timer refused the change: counting follows whatever it holds now.
            this.apply_state(this.now());
            changed?;
            // Part of the start: a sign-out waiting for it to be written begins after this.
            this.bg(this.clone().sync_then_summary());
            Ok::<_, TimerError>(())
        });
        Ok(run.await?)
    }

    /// Sends the change, then fetches the totals that now hold it.
    pub(crate) async fn sync_then_summary(self: Rc<Self>) {
        self.pump_sync().await;
        self.clone().refresh_summary().await;
    }

    fn check_project(&self, project_id: &str, task_id: Option<&str>) -> Result<(), &'static str> {
        let cache = self.cache.borrow();
        let mut projects = cache.me.iter().flat_map(|me| &me.projects);
        let project = projects.find(|p| same_id(&p.id, project_id)).ok_or("Unknown project")?;
        if task_id.is_some_and(|id| !project.tasks.iter().any(|task| same_id(&task.id, id))) {
            return Err("Unknown task");
        }
        Ok(())
    }

    pub(crate) fn is_known_project(&self, project_id: &str, task_id: Option<&str>) -> bool {
        self.check_project(project_id, task_id).is_ok()
    }

    /// The timer's state once the batch of sync events being applied is over: a refused entry and
    /// its adoption arrive as two changes, and the "stopped" between them is not the truth.
    pub(crate) async fn timer_after_batch(&self) -> TimerState {
        while let Some(batch) = self.sync.batch() {
            batch.await;
        }
        self.timer_state()
    }

    /// Stops the timer now. With the idle prompt open the person never answered it: the span is
    /// discarded and the entry stops at its start (quitting, a sign-out, a 401, read-only, Stop).
    pub(crate) async fn stop_timer(self: &Rc<Self>) -> Result<(), TimerError> {
        let Some(session) = self.session() else { return Ok(()) };
        // Nothing more is recorded from the press on, even while the stop is being written, and
        // whatever happens meanwhile: a start saved only now, a wake-up.
        let stopping = self.stops.begin();
        let stopped = self.write_stop(&session, self.now()).await;
        drop(stopping);
        self.apply_state(self.now());
        stopped
    }

    async fn write_stop(self: &Rc<Self>, session: &Session, pressed: Ms) -> Result<(), TimerError> {
        if self.prompt().is_some() {
            self.discard_prompt().await?;
            // Whatever still runs (an entry adopted meanwhile) stops too; nothing if it already did.
            if self.timer_state().is_running() {
                session.timer.stop(Some(pressed)).await?;
            }
            return Ok(());
        }
        let counted = self.counting.is_on();
        if counted {
            self.counting.close(pressed);
            self.stop_sensing();
        }
        // The stop first, then what was counted: if the computer dies now, the stop is on the disk.
        let stopping = session.timer.stop(Some(pressed));
        if counted {
            self.bg(self.settle_blocks(true));
        }
        stopping.await.map(drop)
    }

    /* ---------- what the timer does ---------- */

    /// Called by the timer after each change, once it is saved.
    pub(crate) fn on_timer_change(self: &Rc<Self>, state: &TimerState) {
        match state {
            TimerState::Running(run) => {
                self.remove_notices(&[Notice::OtherDevice, Notice::StopRejected, Notice::AccountBusy]);
                self.remember_selection(&run.project_id, run.task_id.as_deref());
            }
            TimerState::Stopped(stopped) => {
                if self.was_running.get() {
                    let at = stopped.pending_stop.as_ref().map_or_else(|| iso(self.now()), |stop| stop.at.clone());
                    let by_status = self.company.stopping_timer.get();
                    self.update_cache(|cache| cache.last_stop = Some(LastStop { at, by_status }));
                }
                if let Some(other) = stopped.other_device {
                    self.show_other_device(other);
                }
                if stopped.stop_rejected {
                    self.add_notice(Notice::StopRejected);
                }
            }
        }
        self.was_running.set(state.is_running());
        self.apply_state(self.now());
        self.emit_view();
    }

    fn remember_selection(self: &Rc<Self>, project_id: &str, task_id: Option<&str>) {
        let known = self
            .cache
            .borrow()
            .last_selection
            .as_ref()
            .is_some_and(|last| same_id(&last.project_id, project_id) && same_task(last.task_id.as_deref(), task_id));
        if !known {
            let selection = Selection { project_id: project_id.to_owned(), task_id: task_id.map(str::to_owned) };
            self.update_cache(|cache| cache.last_selection = Some(selection));
        }
    }

    /// Makes counting and sensing follow the timer: count the running entry while signed in, awake,
    /// with no prompt open and no stop being written. Put off while sync events are being applied,
    /// so the passing "stopped" between a refused entry and its adoption isn't acted on.
    pub(crate) fn apply_state(self: &Rc<Self>, at: Ms) {
        if self.disposed.get() || self.sync.put_off() {
            return;
        }
        self.totals.follow(&self.timer_state(), at);
        let run = self.running_timer();
        if let Some(prompt) = self.prompt() {
            // Never answered on the person's behalf: the same timer under a new id (an adopted
            // tail, a reconcile) keeps the question open; only a timer that ended elsewhere closes
            // it, as discarded (a closed entry can't be changed any more).
            match &run {
                None => self.drop_prompt(),
                Some(run) => prompt.follow(&run.entry_id),
            }
        }
        let count = self.power.suspended_at.get().is_none() && self.prompt().is_none() && !self.stops.any();
        let want = run.filter(|_| count).map(|run| run.entry_id);
        let counted = self.counting.entry.borrow().clone();
        match (counted, want) {
            (None, None) => {}
            (Some(counted), Some(want)) => {
                if !same_id(&counted, &want) {
                    self.counting.relabel(&want, at);
                }
            }
            (Some(_), None) => {
                self.counting.close(at);
                self.stop_sensing();
                self.bg(self.settle_blocks(true));
            }
            (None, Some(want)) => {
                self.counting.open(&want, at);
                self.start_sensing(at);
            }
        }
    }
}
