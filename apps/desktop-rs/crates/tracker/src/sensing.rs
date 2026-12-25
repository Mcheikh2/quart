//! What is on only while time is counted: the input hook and the samples of the window in front.

use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use std::rc::Rc;

use quart_core::api::block_of;
use quart_core::ports::{AppSample, InputKind};
use quart_core::schedule::Guard;
use quart_core::time::{Ms, SECOND_MS};
use quart_tracking::{IdleDetector, plan_shots};

use crate::Tracker;
use crate::shots::ShotPlan;

const SAMPLE_MS: u64 = 5_000;
/// A sample counts for the time since the one before, at most this much (a late one).
const MAX_SAMPLE_SECONDS: f64 = 10.0;

pub(crate) struct Sensing {
    on: Cell<bool>,
    pub idle: RefCell<IdleDetector>,
    /// The last input forwarded (or the last idle reset): any later idle span starts here.
    quiet_since: Cell<Ms>,
    /// Epoch seconds with input, over the last 10 minutes.
    pub recent_input: RefCell<BTreeSet<i64>>,
    last_sample_at: Cell<Ms>,
    sampling: Cell<bool>,
    sample_loop: RefCell<Option<Guard>>,
}

impl Default for Sensing {
    fn default() -> Self {
        Self {
            on: Cell::default(),
            idle: RefCell::new(IdleDetector::new(5.0)),
            quiet_since: Cell::default(),
            recent_input: RefCell::default(),
            last_sample_at: Cell::default(),
            sampling: Cell::default(),
            sample_loop: RefCell::default(),
        }
    }
}

impl Sensing {
    pub fn is_on(&self) -> bool {
        self.on.get()
    }

    /// The person may still turn out to have been idle since before `at`.
    pub fn may_be_idle_before(&self, at: Ms) -> bool {
        self.on.get() && self.quiet_since.get() < at
    }

    pub fn forget_input_before(&self, at: Ms) {
        self.recent_input.borrow_mut().retain(|second| second * SECOND_MS >= at);
    }
}

impl Tracker {
    pub(crate) fn start_sensing(self: &Rc<Self>, at: Ms) {
        if self.sensing.on.get() || self.disposed.get() {
            return;
        }
        self.sensing.on.set(true);
        self.sensing.idle.borrow_mut().reset(at);
        self.sensing.quiet_since.set(at);
        self.sensing.last_sample_at.set(at);
        self.enter_block(at);
        self.shots.skip_before(at);
        let me = Rc::downgrade(self);
        let heard = Rc::new(move |kind, when| {
            if let Some(tracker) = me.upgrade() {
                tracker.on_input(kind, when);
            }
        });
        if let Err(e) = self.deps.input.start(heard) {
            self.log(&format!("The input hook could not start: {e}"));
        }
        let samples = self.every(SAMPLE_MS, Self::sample_tick);
        self.sensing.sample_loop.replace(Some(samples));
    }

    pub(crate) fn stop_sensing(&self) {
        if !self.sensing.on.replace(false) {
            return;
        }
        let samples = self.sensing.sample_loop.take();
        drop(samples);
        self.deps.input.stop();
    }

    fn on_input(self: &Rc<Self>, kind: InputKind, at: Ms) {
        if !self.sensing.on.get() || !self.counting.is_on() {
            return;
        }
        self.power.locked.set(false);
        // An idle span that ended with this input is still a span: check before forgetting it.
        if let Some(idle_since) = self.idle_since(at) {
            self.open_prompt(idle_since, at);
            return;
        }
        self.counting.acc.borrow_mut().on_input(kind, at);
        self.sensing.idle.borrow_mut().on_input(at);
        self.sensing.quiet_since.set(self.sensing.quiet_since.get().max(at));
        self.sensing.recent_input.borrow_mut().insert(at.div_euclid(SECOND_MS));
    }

    /// Since when nobody has touched the computer, once that is long enough to be idle.
    pub(crate) fn idle_since(&self, at: Ms) -> Option<Ms> {
        self.sensing.idle.borrow_mut().check(at)
    }

    /// A new block: the latest settings apply from here, and its screenshot moments are planned.
    pub(crate) fn enter_block(&self, at: Ms) {
        let block = block_of(at);
        if self.company.active_block.replace(Some(block)) == Some(block) {
            return;
        }
        let settings = self.company.latest.borrow().clone();
        self.sensing.idle.borrow_mut().set_idle_minutes(settings.idle_minutes);
        let mut times = plan_shots(block, settings.screenshots_per_10_min, &*self.deps.rand);
        times.retain(|time| *time >= at);
        self.company.active.replace(settings);
        let taken = self.cache.borrow().shots_taken_in(block);
        self.shots.plan.replace(Some(ShotPlan { block, times, taken }));
    }

    async fn sample_tick(self: Rc<Self>) {
        if !self.sensing.on.get() || self.sensing.sampling.get() {
            return;
        }
        let now = self.now();
        self.enter_block(now);
        let since = now - self.sensing.last_sample_at.replace(now);
        let seconds = (since as f64 / SECOND_MS as f64).min(MAX_SAMPLE_SECONDS);
        self.sensing.sampling.set(true);
        let sample = self.deps.sampler.sample(self.company.include_title()).await;
        self.sensing.sampling.set(false);
        if let Some(sample) = sample
            && self.sensing.on.get()
        {
            // The company may have turned titles off while the window was being read.
            let title = sample.title.filter(|_| self.company.include_title());
            self.counting.acc.borrow_mut().on_app_sample(&AppSample { app: sample.app, title }, now, seconds);
        }
        self.emit_view();
    }
}
