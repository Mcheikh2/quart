//! Today's and this week's time, and the activity shown beside it.

use std::cell::RefCell;
use std::rc::Rc;

use quart_core::api::{BLOCK_MS, OwnSummary};
use quart_core::time::{Ms, SECOND_MS, parse_iso};
use quart_core::timer_state::TimerState;

use crate::Tracker;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Run {
    since: Ms,
    /// `None` while it goes on.
    until: Option<Ms>,
}

#[derive(Default)]
pub(crate) struct Totals {
    /// The server's totals, and when they were fetched.
    summary: RefCell<Option<(OwnSummary, Ms)>>,
    /// The spans this device's timer ran without a break (a switch or an adopted entry is no
    /// break), the last one open while it runs. Live time is their part after the summary's
    /// instant, so the totals never drop between a switch or a stop and the next summary.
    runs: RefCell<Vec<Run>>,
}

impl Totals {
    /// What the server counted: today and this week, in seconds.
    pub fn worked(&self) -> (i64, i64) {
        let summary = self.summary.borrow();
        summary.as_ref().map_or((0, 0), |(data, _)| (data.today.worked_seconds, data.week.worked_seconds))
    }

    /// The person's current work day, as the server counts it.
    pub fn work_day(&self) -> Option<String> {
        self.summary.borrow().as_ref().map(|(data, _)| data.today.work_day.clone())
    }

    fn set(&self, data: OwnSummary, at: Ms) {
        self.summary.replace(Some((data, at)));
        // Runs over before this summary are in it now.
        self.runs.borrow_mut().retain(|run| run.until.is_none_or(|until| until > at));
    }

    pub fn forget(&self) {
        self.summary.take();
        self.runs.borrow_mut().clear();
    }

    /// Opens or closes the timer's current unbroken run.
    pub fn follow(&self, timer: &TimerState, at: Ms) {
        let mut runs = self.runs.borrow_mut();
        let open = runs.last_mut().filter(|run| run.until.is_none());
        match (timer, open) {
            (TimerState::Stopped(stopped), Some(run)) => {
                // A stop at an earlier instant (a discarded idle span) ends the run there.
                let stopped_at = stopped.pending_stop.as_ref().and_then(|stop| parse_iso(&stop.at));
                run.until = Some(stopped_at.map_or(at, |stop| run.since.max(at.min(stop))));
            }
            (TimerState::Running(timer), None) => runs.push(Run { since: started(&timer.started_at), until: None }),
            _ => {}
        }
    }

    /// Seconds the timer ran since the summary was fetched (a minute old at most): the runs' part
    /// after it, whatever entry they were on, a run that just stopped included.
    pub fn live_seconds(&self, now: Ms, timer: &TimerState) -> i64 {
        let Some(at) = self.summary.borrow().as_ref().map(|(_, at)| *at) else {
            return 0;
        };
        let runs = self.runs.borrow();
        // Before the first change is applied, the timer itself says since when it runs.
        let unseen = timer.running().filter(|_| runs.is_empty()).map(|t| Run { since: started(&t.started_at), until: None });
        let ms: Ms = runs.iter().chain(&unseen).map(|run| (run.until.unwrap_or(now).min(now) - run.since.max(at)).max(0)).sum();
        ms / SECOND_MS
    }
}

/// An instant that can't be read counts for nothing.
fn started(at: &str) -> Ms {
    parse_iso(at).unwrap_or(Ms::MAX)
}

impl Tracker {
    pub(crate) async fn refresh_summary(self: Rc<Self>) {
        if !self.account.signed_in.get() {
            return;
        }
        let epoch = self.account.epoch.get();
        // The previous person's totals and screenshots (whose thumbnails `fetch_thumb` would
        // download) never reach the next one.
        let current = || epoch == self.account.epoch.get() && self.account.signed_in.get();
        match self.net.own_summary().await {
            Ok(_) if !current() => return,
            Ok(data) => {
                let day = data.today.work_day.clone();
                self.totals.set(data, self.now());
                match self.net.list_screenshots(&day).await {
                    Ok(list) if current() => drop(self.shots.listed.replace(list)),
                    Ok(_) => {}
                    Err(e) => self.on_request_error(&e, "Summary refresh failed", epoch),
                }
            }
            Err(e) => self.on_request_error(&e, "Summary refresh failed", epoch),
        }
        self.emit_view();
    }

    /// Seconds with input over tracked seconds, last 10 minutes, this device; `None` when nothing
    /// was tracked.
    pub(crate) fn recent_activity(&self, now: Ms) -> Option<f64> {
        let from = now - BLOCK_MS;
        let segments = self.counting.segments.borrow();
        let tracked: Ms = segments.iter().filter_map(|s| s.within(from, now)).map(|(from, to)| to - from).sum();
        let tracked = tracked / SECOND_MS;
        if tracked <= 0 {
            return None;
        }
        let input = self.sensing.recent_input.borrow();
        let active = input.iter().filter(|second| (from..now).contains(&(**second * SECOND_MS))).count();
        Some((active as f64 / tracked as f64).min(1.0))
    }
}

#[cfg(test)]
mod tests {
    use quart_core::api::{TodaySummary, WeekSummary};
    use quart_core::time::iso;
    use quart_core::timer_state::{Running, StopRef, Stopped};

    use super::*;

    fn summary() -> OwnSummary {
        OwnSummary {
            today: TodaySummary { work_day: "2026-11-09".into(), worked_seconds: 3_600, activity: None },
            week: WeekSummary { worked_seconds: 7_200 },
        }
    }

    fn running(since: Ms) -> TimerState {
        TimerState::Running(Running { entry_id: "e".into(), project_id: "p".into(), task_id: None, started_at: iso(since) })
    }

    fn stopped(at: Ms) -> TimerState {
        let stop = StopRef { entry_id: "e".into(), at: iso(at), project_id: "p".into(), task_id: None, reissued: false };
        TimerState::Stopped(Stopped { pending_stop: Some(stop), ..Stopped::default() })
    }

    #[test]
    fn live_time_goes_on_over_a_switch_and_stays_after_a_stop() {
        let totals = Totals::default();
        totals.follow(&running(0), 0);
        assert_eq!(totals.live_seconds(5_000, &running(0)), 0, "no summary yet");
        totals.set(summary(), 10_000);
        assert_eq!(totals.live_seconds(15_500, &running(0)), 5);
        // A switch: another entry, the same run.
        totals.follow(&running(16_000), 16_000);
        assert_eq!(totals.live_seconds(20_000, &running(16_000)), 10);
        // Stopped at an earlier instant.
        totals.follow(&stopped(18_000), 21_000);
        assert_eq!(totals.live_seconds(30_000, &stopped(18_000)), 8);
        // The next summary holds it.
        totals.set(summary(), 31_000);
        assert_eq!(totals.live_seconds(40_000, &stopped(18_000)), 0);
        assert_eq!(totals.worked(), (3_600, 7_200));
    }

    #[test]
    fn a_timer_no_change_was_seen_of_counts_from_its_start() {
        let totals = Totals::default();
        totals.set(summary(), 10_000);
        assert_eq!(totals.live_seconds(12_000, &running(11_000)), 1);
    }
}
