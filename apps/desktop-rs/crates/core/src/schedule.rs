//! Work that repeats, behind a trait so tests move the time themselves.

use std::rc::Rc;
use std::time::Duration;

use tokio::time::{Instant, MissedTickBehavior, interval_at};

use crate::task::LocalFuture;

/// The work, started anew each time.
pub type Job = Rc<dyn Fn() -> LocalFuture>;

pub trait Scheduler {
    /// Starts `job` every `ms` milliseconds, the first time after `ms`, until the guard is dropped.
    /// A run still going doesn't hold back the next one (like `setInterval`): a job that must not
    /// overlap itself checks that.
    fn every(&self, ms: u64, job: Job) -> Guard;
}

/// Undoes something when dropped: stops a schedule, removes a listener.
#[must_use = "dropping the guard ends what it guards"]
pub struct Guard(Option<Box<dyn FnOnce()>>);

impl Guard {
    pub fn new(end: impl FnOnce() + 'static) -> Self {
        Self(Some(Box::new(end)))
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if let Some(end) = self.0.take() {
            end();
        }
    }
}

/// tokio's timers. Needs a `LocalSet`.
#[derive(Debug, Clone, Copy, Default)]
pub struct TokioScheduler;

impl Scheduler for TokioScheduler {
    fn every(&self, ms: u64, job: Job) -> Guard {
        let period = Duration::from_millis(ms.max(1));
        let task = tokio::task::spawn_local(async move {
            let mut ticks = interval_at(Instant::now() + period, period);
            // After a sleep: once, not once for every missed tick.
            ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
            loop {
                ticks.tick().await;
                tokio::task::spawn_local(job());
            }
        });
        Guard::new(move || task.abort())
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[tokio::test(flavor = "current_thread", start_paused = true)]
    async fn a_job_repeats_until_its_guard_is_dropped() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let runs = Rc::new(Cell::new(0));
                let count = runs.clone();
                let guard = TokioScheduler.every(
                    1_000,
                    Rc::new(move || {
                        count.set(count.get() + 1);
                        // Longer than the period: runs may overlap.
                        Box::pin(tokio::time::sleep(Duration::from_secs(5)))
                    }),
                );
                tokio::time::sleep(Duration::from_millis(999)).await;
                assert_eq!(runs.get(), 0);
                tokio::time::sleep(Duration::from_millis(2_002)).await;
                assert_eq!(runs.get(), 3);
                drop(guard);
                tokio::time::sleep(Duration::from_secs(10)).await;
                assert_eq!(runs.get(), 3);
            })
            .await;
    }
}
