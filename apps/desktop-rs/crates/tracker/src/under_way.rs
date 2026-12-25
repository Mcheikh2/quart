//! What is under way, for whoever must leave it alone meanwhile.

use std::cell::Cell;
use std::rc::Rc;

use quart_core::schedule::Guard;

/// How many runs of something are under way.
#[derive(Default)]
pub(crate) struct UnderWay(Rc<Cell<usize>>);

impl UnderWay {
    /// One more, until the guard is dropped.
    pub fn begin(&self) -> Guard {
        let count = self.0.clone();
        count.set(count.get() + 1);
        Guard::new(move || count.set(count.get() - 1))
    }

    pub fn any(&self) -> bool {
        self.0.get() > 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_is_over_when_every_run_is() {
        let under_way = UnderWay::default();
        assert!(!under_way.any());
        let (first, second) = (under_way.begin(), under_way.begin());
        drop(first);
        assert!(under_way.any());
        drop(second);
        assert!(!under_way.any());
    }
}
