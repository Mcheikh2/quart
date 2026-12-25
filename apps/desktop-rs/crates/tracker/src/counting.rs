//! The time being counted, and which entry it belongs to.

use std::cell::RefCell;

use quart_core::api::{BLOCK_MS, BLOCK_SECONDS};
use quart_core::ids::same_id;
use quart_core::time::Ms;
use quart_tracking::ActivityAccumulator;

/// Tracked time of one entry, the same as the accumulator's intervals. `to` is `None` while it goes on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Segment {
    pub entry_id: String,
    pub from: Ms,
    pub to: Option<Ms>,
}

impl Segment {
    /// The part of `[from, to)` this segment covers, or nothing.
    pub fn within(&self, from: Ms, to: Ms) -> Option<(Ms, Ms)> {
        let (from, to) = (self.from.max(from), self.to.unwrap_or(Ms::MAX).min(to));
        (to > from).then_some((from, to))
    }

    fn is_empty(&self) -> bool {
        self.to.is_some_and(|to| to <= self.from)
    }
}

pub(crate) struct Counting {
    pub acc: RefCell<ActivityAccumulator>,
    /// In the order they were counted.
    pub segments: RefCell<Vec<Segment>>,
    /// The entry whose time is being counted now.
    pub entry: RefCell<Option<String>>,
}

impl Default for Counting {
    fn default() -> Self {
        Self {
            acc: RefCell::new(ActivityAccumulator::new(BLOCK_SECONDS)),
            segments: RefCell::default(),
            entry: RefCell::default(),
        }
    }
}

impl Counting {
    pub fn is_on(&self) -> bool {
        self.entry.borrow().is_some()
    }

    pub fn open(&self, entry_id: &str, at: Ms) {
        self.acc.borrow_mut().set_tracking(true, at);
        self.segments.borrow_mut().push(Segment { entry_id: entry_id.to_owned(), from: at, to: None });
        self.entry.replace(Some(entry_id.to_owned()));
    }

    /// Stops counting at `at`, which may be in the past (the start of an idle span).
    pub fn close(&self, at: Ms) {
        self.acc.borrow_mut().set_tracking(false, at);
        let mut segments = self.segments.borrow_mut();
        for s in segments.iter_mut().filter(|s| s.to.is_none_or(|to| to > at)) {
            s.to = Some(at.max(s.from));
        }
        segments.retain(|s| !s.is_empty());
        self.entry.replace(None);
    }

    /// The running entry changed (a switch, an adopted tail): counting goes on under the new id.
    pub fn relabel(&self, entry_id: &str, at: Ms) {
        let mut segments = self.segments.borrow_mut();
        if let Some(last) = segments.last_mut().filter(|s| s.to.is_none()) {
            last.to = Some(at.max(last.from));
        }
        segments.retain(|s| !s.is_empty());
        segments.push(Segment { entry_id: entry_id.to_owned(), from: at, to: None });
        self.entry.replace(Some(entry_id.to_owned()));
    }

    /// Time from `from` on, counted under `old`, is now `new`'s (a deletion split the entry).
    pub fn relabel_from(&self, old: &str, new: &str, from: Ms) {
        let mut segments = self.segments.borrow_mut();
        for s in std::mem::take(&mut *segments) {
            if !same_id(&s.entry_id, old) || s.to.is_some_and(|to| to <= from) {
                segments.push(s);
            } else if s.from >= from {
                segments.push(Segment { entry_id: new.to_owned(), ..s });
            } else {
                segments.push(Segment { entry_id: old.to_owned(), from: s.from, to: Some(from) });
                segments.push(Segment { entry_id: new.to_owned(), from, to: s.to });
            }
        }
        let mut entry = self.entry.borrow_mut();
        if entry.as_deref().is_some_and(|id| same_id(id, old)) {
            *entry = Some(new.to_owned());
        }
    }

    /// The entry a block goes to: the one counted last inside it (the one running at its end).
    pub fn entry_of_block(&self, start: Ms) -> Option<String> {
        let segments = self.segments.borrow();
        let inside = segments.iter().filter_map(|s| Some((s.within(start, start + BLOCK_MS)?.1, &s.entry_id)));
        // Among those that end at the same instant, the one counted last.
        inside.max_by_key(|(end, _)| *end).map(|(_, id)| id.clone())
    }

    /// Segments that ended by `before` are needed no more.
    pub fn forget_before(&self, before: Ms) {
        self.segments.borrow_mut().retain(|s| s.to.is_none_or(|to| to > before));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn segments(c: &Counting) -> Vec<(String, Ms, Option<Ms>)> {
        c.segments.borrow().iter().map(|s| (s.entry_id.clone(), s.from, s.to)).collect()
    }

    fn with(list: &[(&str, Ms, Option<Ms>)]) -> Counting {
        let c = Counting::default();
        c.segments.replace(list.iter().map(|(id, from, to)| Segment { entry_id: (*id).into(), from: *from, to: *to }).collect());
        c
    }

    #[test]
    fn a_deletion_moves_only_the_time_after_it_to_the_new_entry() {
        let c = with(&[("a", 0, Some(10)), ("b", 10, Some(20)), ("A", 20, Some(60)), ("a", 60, None)]);
        c.entry.replace(Some("a".into()));
        c.relabel_from("a", "n", 40);
        assert_eq!(
            segments(&c),
            [
                ("a".into(), 0, Some(10)),
                ("b".into(), 10, Some(20)),
                ("a".into(), 20, Some(40)),
                ("n".into(), 40, Some(60)),
                ("n".into(), 60, None),
            ]
        );
        assert_eq!(c.entry.borrow().as_deref(), Some("n"));
    }

    #[test]
    fn a_block_goes_to_the_entry_counted_last_in_it() {
        let c = with(&[("a", 0, Some(100_000)), ("b", 100_000, Some(650_000)), ("c", 700_000, None)]);
        assert_eq!(c.entry_of_block(0).as_deref(), Some("b"));
        assert_eq!(c.entry_of_block(BLOCK_MS).as_deref(), Some("c"));
        assert_eq!(with(&[("a", 0, Some(100))]).entry_of_block(BLOCK_MS), None);
        // Two that end together (a relabel inside the same second): the later one.
        assert_eq!(with(&[("a", 0, Some(100)), ("b", 50, Some(100))]).entry_of_block(0).as_deref(), Some("b"));
    }
}
