//! Per-block activity counters.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::rc::Rc;

use quart_core::api::{AppUsageUpload, BlockUpload, MAX_APPS_PER_BLOCK, UsageKind};
use quart_core::ports::{AppSample, InputKind};
use quart_core::time::{Ms, SECOND_MS, iso};

/// Idle spans longer than this are clamped to their last day.
const MAX_SPAN_SECONDS: i64 = 86_400;
/// The server's limits on an app's name and a window's title, in UTF-16 units.
const MAX_NAME: usize = 2048;
const MAX_TITLE: usize = 1024;

/// Tracked time `[from, to)`; `to` is `None` while the timer runs.
struct Interval {
    from: i64,
    to: Option<i64>,
}

impl Interval {
    fn holds(&self, s: i64) -> bool {
        s >= self.from && self.to.is_none_or(|to| s < to)
    }

    /// The part of `[start, end)` this interval covers, empty when `lo >= hi`.
    fn overlap(&self, start: i64, end: i64) -> (i64, i64) {
        (self.from.max(start), self.to.map_or(end, |to| to.min(end)))
    }
}

/// What one block counted, as sets of seconds.
#[derive(Default)]
struct BlockCounts {
    active: HashSet<i64>,
    keyboard: HashSet<i64>,
    mouse: HashSet<i64>,
    idle: HashSet<i64>,
    /// One app per second, the last sample wins.
    apps: BTreeMap<i64, Rc<AppSample>>,
}

/// Counts what happens while the timer runs. It holds no timers and never sees what was typed: the
/// tracker feeds it input, idle spans, app samples and the timer's state.
///
/// Everything is in whole seconds since the epoch. Tracked time is a list of intervals that never
/// overlap; every counter only counts seconds inside it.
///
/// [`flush`](Self::flush) is a cumulative snapshot while a block is incomplete and forgets nothing.
/// A flush that covers the whole block marks it done and frees it.
pub struct ActivityAccumulator {
    /// Length of a block, in seconds.
    size: i64,
    intervals: Vec<Interval>,
    /// Where the last interval ended: the next one never starts before.
    last_to: Option<i64>,
    blocks: HashMap<i64, BlockCounts>,
    /// Starts of the blocks completely flushed.
    done: HashSet<i64>,
    /// The latest second heard of.
    latest: i64,
}

impl ActivityAccumulator {
    pub fn new(block_seconds: i64) -> Self {
        Self {
            size: block_seconds,
            intervals: Vec::new(),
            last_to: None,
            blocks: HashMap::new(),
            done: HashSet::new(),
            latest: 0,
        }
    }

    pub fn set_tracking(&mut self, on: bool, at: Ms) {
        let s = second_of(at);
        self.latest = self.latest.max(s);
        match self.intervals.last_mut().filter(|iv| iv.to.is_none()) {
            None if on => {
                let from = self.last_to.map_or(s, |last| s.max(last));
                self.intervals.push(Interval { from, to: None });
            }
            Some(open) if !on => {
                let to = s.max(open.from);
                open.to = Some(to);
                self.last_to = Some(to);
                // An interval of no length holds no time.
                if to == open.from {
                    self.intervals.pop();
                }
            }
            _ => {}
        }
        self.prune();
    }

    pub fn on_input(&mut self, kind: InputKind, at: Ms) {
        let s = second_of(at);
        self.latest = self.latest.max(s);
        if !self.is_tracked(s) {
            return;
        }
        let Some(block) = self.block(s) else { return };
        block.active.insert(s);
        match kind {
            InputKind::Keyboard => block.keyboard.insert(s),
            InputKind::Mouse => block.mouse.insert(s),
        };
    }

    pub fn on_idle_span(&mut self, from: Ms, to: Ms) {
        let end = second_of(to);
        self.latest = self.latest.max(end);
        let start = second_of(from).max(end - MAX_SPAN_SECONDS);
        let tracked: Vec<_> = self.intervals.iter().map(|iv| iv.overlap(start, end)).collect();
        for s in tracked.into_iter().flat_map(|(lo, hi)| lo..hi) {
            if let Some(block) = self.block(s) {
                block.idle.insert(s);
            }
        }
    }

    /// `sample` was in front for the `seconds` before `at`.
    pub fn on_app_sample(&mut self, sample: &AppSample, at: Ms, seconds: f64) {
        let end = second_of(at);
        self.latest = self.latest.max(end);
        // The cast drops the fraction, and makes NaN 0.
        let seconds = seconds.clamp(0.0, self.size as f64) as i64;
        let app = cut(trim(&sample.app), MAX_NAME);
        if app.is_empty() || seconds == 0 {
            return;
        }
        let title = sample.title.as_deref().filter(|t| !t.is_empty()).map(|t| cut(t, MAX_TITLE).to_owned());
        let sample = Rc::new(AppSample { app: app.to_owned(), title });
        for s in end - seconds..end {
            if self.is_tracked(s)
                && let Some(block) = self.block(s)
            {
                block.apps.insert(s, sample.clone());
            }
        }
    }

    /// What the block starting at `block_start` counted before `until`, or `None` when it holds no
    /// tracked time or was completely flushed already.
    pub fn flush(&mut self, block_start: Ms, entry_id: &str, until: Ms) -> Option<BlockUpload> {
        let start = second_of(block_start);
        if self.done.contains(&start) {
            return None;
        }
        let block_end = start + self.size;
        let end = second_of(until).min(block_end);
        let tracked_seconds = self.tracked_in(start, end);
        if tracked_seconds == 0 {
            return None;
        }
        let nothing = BlockCounts::default();
        let counts = self.blocks.get(&start).unwrap_or(&nothing);
        let count = |seconds: &HashSet<i64>| {
            i64::try_from(seconds.iter().filter(|s| **s < end && self.is_tracked(**s)).count()).unwrap_or(i64::MAX)
        };
        let upload = BlockUpload {
            entry_id: entry_id.to_owned(),
            block_start: iso(start * SECOND_MS),
            tracked_seconds,
            active_seconds: count(&counts.active),
            keyboard_seconds: count(&counts.keyboard),
            mouse_seconds: count(&counts.mouse),
            idle_seconds: count(&counts.idle),
            apps: per_app(counts.apps.iter().filter(|(s, _)| **s < end && self.is_tracked(**s)).map(|(_, sample)| &**sample)),
        };
        if end == block_end {
            self.done.insert(start);
            self.blocks.remove(&start);
            self.prune();
        }
        Some(upload)
    }

    /// Blocks with tracked time that have not been completely flushed, oldest first.
    pub fn open_block_starts(&self) -> Vec<Ms> {
        self.open_starts().into_iter().map(|s| s * SECOND_MS).collect()
    }

    fn open_starts(&self) -> BTreeSet<i64> {
        let mut starts = BTreeSet::new();
        for iv in &self.intervals {
            let last = iv.to.map_or(self.latest, |to| to - 1).max(iv.from);
            let mut start = self.block_of(iv.from);
            while start <= last {
                if !self.done.contains(&start) {
                    starts.insert(start);
                }
                start += self.size;
            }
        }
        starts
    }

    /// Forgets closed intervals and counts older than the oldest block that is not done.
    fn prune(&mut self) {
        let oldest = self.open_starts().first().copied().unwrap_or(i64::MAX);
        self.intervals.retain(|iv| iv.to.is_none_or(|to| to > oldest));
        self.blocks.retain(|start, _| *start >= oldest);
        // Nothing can be tracked before the first interval left (or the last stop): older marks are of no use.
        let floor = self.intervals.first().map(|iv| iv.from).or(self.last_to).unwrap_or(0);
        let floor = self.block_of(floor);
        self.done.retain(|start| *start >= floor);
    }

    fn tracked_in(&self, start: i64, end: i64) -> i64 {
        self.intervals.iter().map(|iv| iv.overlap(start, end)).map(|(lo, hi)| (hi - lo).max(0)).sum()
    }

    fn is_tracked(&self, s: i64) -> bool {
        self.intervals.iter().any(|iv| iv.holds(s))
    }

    fn block_of(&self, s: i64) -> i64 {
        s - s.rem_euclid(self.size)
    }

    /// The counts of the block holding second `s`, or `None` if that block is done.
    fn block(&mut self, s: i64) -> Option<&mut BlockCounts> {
        let start = self.block_of(s);
        (!self.done.contains(&start)).then(|| self.blocks.entry(start).or_default())
    }
}

fn second_of(at: Ms) -> i64 {
    at.div_euclid(SECOND_MS)
}

/// The seconds of each app, the most used first, with its latest title. `samples` holds one per
/// second, oldest first.
fn per_app<'a>(samples: impl Iterator<Item = &'a AppSample>) -> Vec<AppUsageUpload> {
    let mut apps: Vec<AppUsageUpload> = Vec::new();
    let mut place: HashMap<&str, usize> = HashMap::new();
    for sample in samples {
        let i = *place.entry(&sample.app).or_insert_with(|| {
            apps.push(AppUsageUpload { kind: UsageKind::App, name: sample.app.clone(), title: None, seconds: 0 });
            apps.len() - 1
        });
        apps[i].seconds += 1;
        if sample.title.is_some() {
            apps[i].title.clone_from(&sample.title);
        }
    }
    apps.sort_by_key(|a| std::cmp::Reverse(a.seconds));
    apps.truncate(MAX_APPS_PER_BLOCK);
    apps
}

/// Trims what JavaScript trims. The server does the same and refuses a name with nothing left.
fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// The start of `text`, at most `max` UTF-16 units long (as the server counts), whole characters only.
fn cut(text: &str, max: usize) -> &str {
    let mut units = 0;
    let end = text.char_indices().find(|(_, c)| {
        units += c.len_utf16();
        units > max
    });
    end.map_or(text, |(i, _)| &text[..i])
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: i64 = 60;

    /// Tracks and flushes six whole blocks starting at second `from`.
    fn six_full_blocks(a: &mut ActivityAccumulator, from: i64) {
        let block = |i: i64| (from + i * 10 * MINUTE) * SECOND_MS;
        a.set_tracking(true, block(0));
        for i in 0..6 {
            a.on_input(InputKind::Mouse, block(i));
        }
        a.set_tracking(false, block(6));
        for i in 0..6 {
            assert!(a.flush(block(i), "e", block(6)).is_some());
        }
    }

    #[test]
    fn a_start_and_a_stop_in_the_same_second_leave_nothing_behind() {
        let mut a = ActivityAccumulator::new(600);
        a.set_tracking(true, 5_200);
        a.set_tracking(false, 5_800);
        assert!(a.open_block_starts().is_empty());
        six_full_blocks(&mut a, 600);
        assert!(a.open_block_starts().is_empty());
        assert!(a.intervals.is_empty() && a.blocks.is_empty());
    }

    #[test]
    fn a_stop_before_the_start_leaves_nothing_behind() {
        let mut a = ActivityAccumulator::new(600);
        a.set_tracking(true, 100_000);
        a.set_tracking(false, 40_000);
        assert!(a.open_block_starts().is_empty());
        six_full_blocks(&mut a, 1_200);
        assert!(a.open_block_starts().is_empty());
        assert!(a.intervals.is_empty() && a.blocks.is_empty());
    }

    #[test]
    fn text_is_cut_like_javascript_but_never_through_a_character() {
        assert_eq!(cut("abc", 3), "abc");
        assert_eq!(cut("abcd", 3), "abc");
        assert_eq!(cut("éàç", 2), "éà");
        // An emoji is two units: it doesn't fit in the last one.
        assert_eq!(cut("a😀b", 2), "a");
        assert_eq!(cut("a😀b", 3), "a😀");
        assert_eq!(trim("\u{feff} Code\n"), "Code");
    }
}
