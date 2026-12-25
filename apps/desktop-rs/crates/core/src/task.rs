//! Work on the engine's thread that runs to its end whether or not anyone waits for it, as a
//! JavaScript promise does. (A plain Rust future only runs while something polls it: dropping one
//! half-way would leave a stop written but not recorded.) All of it needs a tokio `LocalSet`.

use std::cell::Cell;
use std::future::Future;
use std::rc::Rc;

use futures_util::future::LocalBoxFuture;
use tokio::sync::{Mutex, Notify};

pub type LocalFuture<T = ()> = LocalBoxFuture<'static, T>;

/// Starts `work` as its own task and gives its result. Dropping what this returns stops nothing.
pub fn start<T: 'static>(work: impl Future<Output = T> + 'static) -> LocalFuture<T> {
    let task = tokio::task::spawn_local(work);
    Box::pin(async move {
        match task.await {
            Ok(value) => value,
            Err(e) if e.is_panic() => std::panic::resume_unwind(e.into_panic()),
            // The engine is being torn down, and whoever waits here with it.
            Err(_) => std::future::pending().await,
        }
    })
}

/// Runs what it is given one after the other, in the order of the calls.
#[derive(Default)]
pub struct Serial(Rc<Mutex<()>>);

impl Serial {
    /// `work` begins once everything asked for before it is over.
    pub fn run<T: 'static>(&self, work: impl Future<Output = T> + 'static) -> LocalFuture<T> {
        let turn = self.0.clone();
        start(async move {
            let _turn = turn.lock().await;
            work.await
        })
    }
}

/// The background work of one owner, so that it can be waited for.
#[derive(Default)]
pub struct TaskGroup {
    running: Cell<usize>,
    ended: Notify,
}

/// Counts a task out however it ends, a panic included.
struct Ended(Rc<TaskGroup>);

impl Drop for Ended {
    fn drop(&mut self) {
        self.0.running.set(self.0.running.get() - 1);
        self.0.ended.notify_waiters();
    }
}

impl TaskGroup {
    /// [`start`], counted.
    pub fn start<T: 'static>(self: &Rc<Self>, work: impl Future<Output = T> + 'static) -> LocalFuture<T> {
        self.running.set(self.running.get() + 1);
        let ended = Ended(self.clone());
        start(async move {
            let _ended = ended;
            work.await
        })
    }

    pub fn is_idle(&self) -> bool {
        self.running.get() == 0
    }

    /// Resolves once nothing of the group runs, work started meanwhile included.
    pub async fn idle(&self) {
        while !self.is_idle() {
            self.ended.notified().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::testing::{run, yield_all};

    #[test]
    fn work_goes_on_when_nobody_waits_for_it() {
        run(async {
            let done = Rc::new(Cell::new(false));
            let mark = done.clone();
            drop(start(async move {
                tokio::task::yield_now().await;
                mark.set(true);
            }));
            yield_all().await;
            assert!(done.get());
        });
    }

    #[test]
    fn serial_work_keeps_the_order_of_the_calls() {
        run(async {
            let serial = Serial::default();
            let seen = Rc::new(RefCell::new(Vec::new()));
            let job = |name: &'static str, yields: usize| {
                let seen = seen.clone();
                serial.run(async move {
                    for _ in 0..yields {
                        tokio::task::yield_now().await;
                    }
                    seen.borrow_mut().push(name);
                    name
                })
            };
            let (slow, quick) = (job("slow", 5), job("quick", 0));
            // Waited for in the other order, and the first one's caller gives up.
            assert_eq!(quick.await, "quick");
            drop(slow);
            assert_eq!(*seen.borrow(), ["slow", "quick"]);
        });
    }

    #[test]
    fn a_group_is_idle_once_its_work_and_what_that_started_are_over() {
        run(async {
            let group = Rc::new(TaskGroup::default());
            group.idle().await;
            let done = Rc::new(Cell::new(0));
            let (inner, count) = (group.clone(), done.clone());
            drop(group.start(async move {
                tokio::task::yield_now().await;
                let count_too = count.clone();
                drop(inner.start(async move {
                    tokio::task::yield_now().await;
                    count_too.set(count_too.get() + 1);
                }));
                count.set(count.get() + 1);
            }));
            assert!(!group.is_idle());
            group.idle().await;
            assert_eq!(done.get(), 2);
        });
    }
}
