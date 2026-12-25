//! The engine's thread. The tracker and everything it holds live on one thread of their own; the
//! rest of the app sends it work and waits for the answer without blocking anything.

use std::fmt;
use std::future::Future;
use std::rc::Rc;

use quart_core::ports::PortError;
use quart_core::task::LocalFuture;
use tokio::sync::{mpsc, oneshot};
use tokio::task::{LocalSet, spawn_local};

/// Work for the engine's thread. It is given what runs there, or `None` when that could not start.
type Job<T> = Box<dyn FnOnce(Option<&Rc<T>>) -> LocalFuture + Send>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineError {
    /// What the engine runs could not start: nothing will be done until Quart is opened again.
    NotStarted,
    /// The work broke off without an answer.
    Broken,
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotStarted => "Quart could not start",
            Self::Broken => "The command broke off",
        })
    }
}

impl std::error::Error for EngineError {}

/// The way to the engine's thread, from any other one.
pub struct Engine<T> {
    jobs: mpsc::UnboundedSender<Job<T>>,
}

impl<T> Clone for Engine<T> {
    fn clone(&self) -> Self {
        Self { jobs: self.jobs.clone() }
    }
}

/// The work waiting for the engine's thread.
pub struct Jobs<T> {
    waiting: mpsc::UnboundedReceiver<Job<T>>,
}

impl<T: 'static> Engine<T> {
    pub fn channel() -> (Self, Jobs<T>) {
        let (jobs, waiting) = mpsc::unbounded_channel();
        (Self { jobs }, Jobs { waiting })
    }

    /// Hands `work` over at once, in the order of the calls; it runs to its end whether or not the
    /// answer is waited for.
    pub fn ask<R: Send + 'static>(
        &self,
        work: impl FnOnce(&Rc<T>) -> LocalFuture<R> + Send + 'static,
    ) -> impl Future<Output = Result<R, EngineError>> + Send + 'static {
        let (answer, answered) = oneshot::channel();
        let job: Job<T> = Box::new(move |running| match running {
            None => {
                // Nobody may be waiting any more: that is fine, here and below.
                let _ = answer.send(Err(EngineError::NotStarted));
                Box::pin(std::future::ready(()))
            }
            Some(running) => {
                let work = work(running);
                Box::pin(async move {
                    let _ = answer.send(Ok(work.await));
                })
            }
        });
        // When the thread is gone the job is dropped, and `answered` says so.
        let _ = self.jobs.send(job);
        async move { answered.await.unwrap_or(Err(EngineError::Broken)) }
    }
}

impl<T: 'static> Jobs<T> {
    /// Starts what the engine runs, says whether it did, then does the work it is sent, in order.
    /// Work sent meanwhile waits. Ends when no [`Engine`] is left. Needs a `LocalSet`.
    pub async fn serve(
        mut self,
        start: impl Future<Output = Result<Rc<T>, PortError>> + 'static,
        started: impl FnOnce(Result<(), PortError>),
    ) {
        // A task of its own: a panic in there is a failed start, not the end of this thread.
        let running = match spawn_local(start).await {
            Ok(Ok(running)) => {
                started(Ok(()));
                Some(running)
            }
            Ok(Err(e)) => {
                started(Err(e));
                None
            }
            Err(e) => {
                started(Err(e.into()));
                None
            }
        };
        while let Some(job) = self.waiting.recv().await {
            let running = running.clone();
            // In the task, so that work which panics breaks off alone. Tasks begin in this order.
            spawn_local(async move { job(running.as_ref()).await });
        }
    }

    /// [`Self::serve`] on a thread of its own, for as long as the app runs.
    pub fn spawn<F>(
        self,
        start: impl FnOnce() -> F + Send + 'static,
        started: impl FnOnce(Result<(), PortError>) + Send + 'static,
    ) -> std::io::Result<()>
    where
        F: Future<Output = Result<Rc<T>, PortError>> + 'static,
        T: 'static,
    {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        std::thread::Builder::new().name("quart-engine".into()).spawn(move || {
            // `start` is only called inside the task, where a panic is caught.
            let start = async move { start().await };
            LocalSet::new().block_on(&runtime, self.serve(start, started));
        })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::sync::mpsc::channel;
    use std::time::Duration;

    use super::*;

    type Seen = RefCell<Vec<u8>>;

    fn running() -> Engine<Seen> {
        let (engine, jobs) = Engine::channel();
        jobs.spawn(|| async { Ok(Rc::new(Seen::default())) }, |started| assert!(started.is_ok())).unwrap();
        engine
    }

    fn wait<T>(work: impl Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(work)
    }

    #[test]
    fn work_starts_in_the_order_of_the_calls_and_goes_on_when_nobody_waits() {
        let engine = running();
        let push = |n: u8, ms: u64| {
            engine.ask(move |seen| {
                seen.borrow_mut().push(n);
                let seen = seen.clone();
                Box::pin(async move {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    seen.borrow_mut().push(n * 10);
                })
            })
        };
        drop(push(1, 30));
        let second = push(2, 60);
        assert_eq!(wait(second), Ok(()));
        let seen = wait(engine.ask(|seen| {
            let seen = seen.borrow().clone();
            Box::pin(async move { seen })
        }));
        assert_eq!(seen, Ok(vec![1, 2, 10, 20]));
    }

    #[test]
    fn work_that_panics_breaks_off_alone() {
        let engine = running();
        let broken = engine.ask(|_| -> LocalFuture { panic!("a bug (expected in this test)") });
        assert_eq!(wait(broken), Err(EngineError::Broken));
        assert_eq!(wait(engine.ask(|_| Box::pin(async { 7 }))), Ok(7));
    }

    #[test]
    fn what_could_not_start_is_told_once_and_every_work_is_refused() {
        for panics in [false, true] {
            let (engine, jobs) = Engine::<Seen>::channel();
            // Asked before the start is over: it waits for it.
            let early = engine.ask(|_| Box::pin(async {}));
            let (tell, told) = channel();
            jobs.spawn(
                move || async move { if panics { panic!("a bug (expected in this test)") } else { Err("disk full".into()) } },
                move |started| tell.send(started.unwrap_err().to_string()).unwrap(),
            )
            .unwrap();
            assert_eq!(wait(early), Err(EngineError::NotStarted));
            assert_eq!(wait(engine.ask(|_| Box::pin(async {}))), Err(EngineError::NotStarted));
            assert!(told.recv().unwrap().contains(if panics { "panic" } else { "disk full" }));
            assert!(told.recv().is_err());
        }
    }
}
