//! Sleep, wake-up and the lock screen.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use quart_core::ports::PowerEvent;
use quart_core::schedule::Guard;
use quart_core::time::{Ms, iso};

use crate::Tracker;

#[derive(Default)]
pub(crate) struct Power {
    pub suspended_at: Cell<Option<Ms>>,
    pub locked: Cell<bool>,
    listening: RefCell<Option<Guard>>,
}

impl Tracker {
    pub(crate) fn attach_power(self: &Rc<Self>) {
        let me = Rc::downgrade(self);
        let guard = self.deps.power.listen(Rc::new(move |event| {
            let Some(tracker) = me.upgrade() else { return };
            match event {
                PowerEvent::Suspend => tracker.on_suspend(tracker.now()),
                PowerEvent::Resume => {
                    tracker.recheck_mac_permissions();
                    tracker.on_resume(tracker.now());
                }
                // A locked screen captures nothing worth keeping; idle detection handles the time.
                PowerEvent::LockScreen => tracker.power.locked.set(true),
                PowerEvent::UnlockScreen => tracker.power.locked.set(false),
            }
        }));
        self.power.listening.replace(Some(guard));
    }

    pub(crate) fn detach_power(&self) {
        let guard = self.power.listening.take();
        drop(guard);
    }

    pub(crate) fn on_suspend(self: &Rc<Self>, at: Ms) {
        if self.power.suspended_at.get().is_some() || self.disposed.get() {
            return;
        }
        self.power.suspended_at.set(Some(at));
        let prompt = self.prompt();
        if let Some(prompt) = &prompt {
            prompt.fall_asleep(at);
        }
        if self.running_timer().is_some() {
            self.mark_alive(prompt.map_or(at, |p| p.idle_since));
        }
        self.apply_state(at);
        self.emit_view();
    }

    pub(crate) fn on_resume(self: &Rc<Self>, at: Ms) {
        let Some(since) = self.power.suspended_at.get().filter(|_| !self.disposed.get()) else {
            return;
        };
        self.power.suspended_at.set(None);
        self.sync.last_tick_at.set(Some(at));
        let slept_long = at - since > self.idle_ms();
        match (self.prompt(), self.running_timer().filter(|_| slept_long)) {
            (Some(prompt), _) => prompt.wake_up(at.max(since)),
            (None, Some(run)) => self.ask_about(since, run.entry_id, at),
            (None, None) => self.apply_state(at),
        }
        if self.account.signed_in.get()
            && let Some(session) = self.session()
        {
            session.engine.wake();
            self.bg(self.clone().refresh_me());
            self.bg_try(session.timer.reconcile());
            self.bg(self.pump_sync());
        }
        self.emit_view();
    }

    /// The tracker was alive (and the person there) at `at`: after a crash, idle time starts there.
    pub(crate) fn mark_alive(self: &Rc<Self>, at: Ms) {
        self.update_cache(|cache| cache.last_alive_at = Some(iso(at)));
    }
}
