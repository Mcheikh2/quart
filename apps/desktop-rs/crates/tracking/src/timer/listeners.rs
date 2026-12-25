//! Who hears of the timer's changes.

use std::cell::{Cell, RefCell};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::rc::Rc;

use quart_core::schedule::Guard;
use quart_core::timer_state::TimerState;

type Listener = Rc<dyn Fn(&TimerState)>;

#[derive(Default)]
pub struct Listeners {
    all: Rc<RefCell<Vec<(u64, Listener)>>>,
    next: Cell<u64>,
}

impl Listeners {
    pub fn add(&self, listener: Listener) -> Guard {
        let key = self.next.replace(self.next.get() + 1);
        self.all.borrow_mut().push((key, listener));
        let all = self.all.clone();
        Guard::new(move || {
            // Dropped after the borrow: what the listener holds may come back here as it goes.
            let _gone = {
                let mut all = all.borrow_mut();
                all.iter().position(|(k, _)| *k == key).map(|i| all.remove(i))
            };
        })
    }

    /// Calls those there now: a listener may add or remove others, or call the timer. One that
    /// panics is noted and skipped: the change is made, and the others must hear of it.
    pub fn tell(&self, state: &TimerState) {
        let now = self.all.borrow().clone();
        for (_, listener) in now {
            if catch_unwind(AssertUnwindSafe(|| listener(state))).is_err() {
                log::error!("a timer listener failed");
            }
        }
    }

    pub fn clear(&self) {
        drop(self.all.take());
    }
}
