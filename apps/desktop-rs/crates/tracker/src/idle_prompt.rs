//! The question "keep this idle time?". Counting stopped at `idle_since`; only the person's own
//! answer keeps the span.

use std::cell::RefCell;
use std::rc::Rc;

use quart_core::bridge::IdleResolution;
use quart_core::ids::same_id;
use quart_core::ports::PortError;
use quart_core::time::{Ms, SECOND_MS, parse_iso};
use quart_tracking::TimerError;

use crate::Tracker;
use crate::timer_ops::Change;
use crate::under_way::UnderWay;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Span {
    from: Ms,
    /// `None` while it goes on.
    to: Option<Ms>,
}

pub(crate) struct Prompt {
    pub idle_since: Ms,
    entry_id: RefCell<String>,
    /// The spans since then while the machine was awake, which "keep" counts again (a sleep in
    /// between never is). Never empty.
    awake: RefCell<Vec<Span>>,
    /// The span is being discarded: "keep" comes too late.
    discards: UnderWay,
}

impl Prompt {
    /// The timer goes on under this id.
    pub fn follow(&self, entry_id: &str) {
        let mut mine = self.entry_id.borrow_mut();
        if !same_id(&mine, entry_id) {
            *mine = entry_id.to_owned();
        }
    }

    fn is_about(&self, entry_id: &str) -> bool {
        same_id(&self.entry_id.borrow(), entry_id)
    }

    pub fn fall_asleep(&self, at: Ms) {
        if let Some(last) = self.awake.borrow_mut().last_mut().filter(|span| span.to.is_none()) {
            last.to = Some(at.max(last.from));
        }
    }

    pub fn wake_up(&self, at: Ms) {
        self.awake.borrow_mut().push(Span { from: at, to: None });
    }
}

impl Tracker {
    pub(crate) fn prompt(&self) -> Option<Rc<Prompt>> {
        self.prompt.borrow().clone()
    }

    /// Whether this very question is still open.
    fn is_open(&self, prompt: &Rc<Prompt>) -> bool {
        self.prompt.borrow().as_ref().is_some_and(|open| Rc::ptr_eq(open, prompt))
    }

    /// Since when nobody has answered for this entry.
    pub(crate) fn idle_since_of(&self, entry_id: &str) -> Option<Ms> {
        self.prompt().filter(|p| p.is_about(entry_id)).map(|p| p.idle_since)
    }

    /// Asks about the time since `idle_since`, of which the person's computer was awake from
    /// `awake_from` on.
    pub(crate) fn ask_about(&self, idle_since: Ms, entry_id: String, awake_from: Ms) {
        self.prompt.replace(Some(Rc::new(Prompt {
            idle_since,
            entry_id: RefCell::new(entry_id),
            awake: RefCell::new(vec![Span { from: awake_from, to: None }]),
            discards: UnderWay::default(),
        })));
    }

    /// Nobody has touched the computer since `idle_since`: stop counting there, and ask.
    pub(crate) fn open_prompt(self: &Rc<Self>, idle_since: Ms, at: Ms) {
        let counted = self.counting.entry.borrow().clone();
        let Some(entry_id) = counted.filter(|_| self.prompt().is_none()) else {
            return;
        };
        let since = idle_since.min(at);
        self.counting.close(since);
        self.stop_sensing();
        self.ask_about(since, entry_id, since);
        self.emit_view();
    }

    pub(crate) async fn answer_prompt(self: Rc<Self>, choice: IdleResolution) -> Result<(), PortError> {
        let Some(prompt) = self.prompt().filter(|_| self.session().is_some()) else {
            return Ok(());
        };
        if choice == IdleResolution::Keep {
            // The other answer was given first, or Stop pressed (in the tray, say).
            if prompt.discards.any() || self.stops.any() {
                return Ok(());
            }
            self.keep_prompt(self.now());
            self.bg(self.settle_blocks(false));
            self.emit_view();
            return Ok(());
        }
        let _discarding = prompt.discards.begin();
        // Never decided on the passing "stopped" of a batch of sync events (an adopted tail).
        let state = self.timer_after_batch().await;
        if choice == IdleResolution::DiscardContinue
            && let Some(run) = state.running()
            && self.is_known_project(&run.project_id, run.task_id.as_deref())
        {
            // A start like any other: refused during a sign-in or sign-out, while read-only, or
            // without the macOS permissions. It discards the prompt first.
            self.clone().change_timer(Change::Start, run.project_id.clone(), run.task_id.clone()).await?;
        }
        // Discarded in any case, also when the start was refused.
        if self.prompt().is_some() {
            self.discard_prompt().await?;
        }
        self.emit_view();
        Ok(())
    }

    /// The person answered "keep": the prompt's awake spans are counted again and marked idle up to
    /// `at`, and counting and sensing go on from there.
    fn keep_prompt(self: &Rc<Self>, at: Ms) {
        let Some(prompt) = self.prompt.take() else { return };
        let entry_id = prompt.entry_id.borrow().clone();
        let awake = prompt.awake.borrow().clone();
        for (i, span) in awake.iter().enumerate() {
            if i + 1 == awake.len() && span.to.is_none() {
                self.counting.open(&entry_id, span.from.min(at));
                continue;
            }
            let to = span.to.unwrap_or(at);
            if to > span.from {
                self.counting.open(&entry_id, span.from);
                self.counting.close(to);
            }
        }
        self.counting.acc.borrow_mut().on_idle_span(prompt.idle_since, at);
        if self.counting.is_on() {
            self.start_sensing(at);
        }
    }

    /// The prompt ends without an explicit answer, or with a discard: the span since `idle_since`
    /// goes. The entry stops there (at least 1 s after its start), and screenshots taken in the span
    /// are dropped. If the stop can't be written the prompt stays open.
    pub(crate) async fn discard_prompt(self: &Rc<Self>) -> Result<(), TimerError> {
        let (Some(prompt), Some(session)) = (self.prompt(), self.session()) else {
            return Ok(());
        };
        let _discarding = prompt.discards.begin();
        let pressed = self.now();
        // Read once a batch of sync events is applied: its passing "stopped" would skip the stop
        // and leave the adopted tail running, the idle span billed.
        let state = self.timer_after_batch().await;
        // The prompt follows the running timer under a new id (an adopted tail): that one stops.
        if let Some(run) = state.running()
            && (prompt.is_about(&run.entry_id) || self.is_open(&prompt))
        {
            let earliest = parse_iso(&run.started_at).map_or(prompt.idle_since, |start| start + SECOND_MS);
            let at = pressed.min(prompt.idle_since.max(earliest));
            let stopped = session.timer.stop(Some(at)).await;
            self.apply_state(self.now());
            stopped?;
        }
        if self.is_open(&prompt) {
            self.drop_prompt();
        }
        Ok(())
    }

    /// Closes the prompt as discarded; nothing runs any more for its entry.
    pub(crate) fn drop_prompt(self: &Rc<Self>) {
        let Some(prompt) = self.prompt.take() else { return };
        // Shots taken while nobody was there go with the discarded span.
        self.drop_held(|shot| shot.taken_at >= prompt.idle_since);
        // The blocks that waited for the decision can go now.
        self.bg(self.settle_blocks(true));
        self.emit_view();
    }
}
