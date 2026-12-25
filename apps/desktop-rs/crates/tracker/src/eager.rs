//! Calls that begin when they are made.
//!
//! A JavaScript `async` function runs up to its first `await` before its caller goes on, and the
//! tracker was written with that in mind: Stop must turn the input hook off, and take its instant,
//! before `stop()` returns. A Rust future does nothing until it is polled, and a task only starts
//! at the next turn of the engine's thread, so [`begin`] gives the work its first turn itself.

use std::future::{Future, ready};
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

use quart_core::task::{LocalFuture, TaskGroup, start};

/// Runs `work` up to its first wait, then as its own task, whether or not anyone waits for it.
pub(crate) fn begin<T: 'static>(work: impl Future<Output = T> + 'static) -> LocalFuture<T> {
    begin_with(work, |rest| start(rest))
}

/// [`begin`], counted in `group` until it ends.
pub(crate) fn begin_in<T: 'static>(group: &Rc<TaskGroup>, work: impl Future<Output = T> + 'static) -> LocalFuture<T> {
    begin_with(work, |rest| group.start(rest))
}

fn begin_with<T: 'static>(
    work: impl Future<Output = T> + 'static,
    go_on: impl FnOnce(LocalFuture<T>) -> LocalFuture<T>,
) -> LocalFuture<T> {
    let mut work: LocalFuture<T> = Box::pin(work);
    // No wake-up is lost to this waker: the new task polls the work again as soon as it runs.
    match work.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => Box::pin(ready(value)),
        Poll::Pending => go_on(work),
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use quart_core::testing::{Gate, run, yield_all};

    use super::*;

    #[test]
    fn work_starts_at_the_call_and_ends_on_its_own() {
        run(async {
            let steps = Rc::new(Cell::new(0));
            let (gate, seen) = (Gate::default(), steps.clone());
            let until = gate.clone();
            drop(begin(async move {
                seen.set(1);
                until.passed().await;
                seen.set(2);
            }));
            assert_eq!(steps.get(), 1);
            gate.open();
            yield_all().await;
            assert_eq!(steps.get(), 2);
        });
    }

    #[test]
    fn a_group_counts_only_what_still_runs() {
        run(async {
            let group = Rc::new(TaskGroup::default());
            assert_eq!(begin_in(&group, ready(7)).await, 7);
            assert!(group.is_idle());
            let gate = Gate::default();
            let until = gate.clone();
            let work = begin_in(&group, async move { until.passed().await });
            assert!(!group.is_idle());
            gate.open();
            work.await;
            group.idle().await;
        });
    }
}
