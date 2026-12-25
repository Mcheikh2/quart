//! When the window hides, closes or quits the app, and how the app ends
//! (`apps/desktop/src/main/windows/lifecycle.ts`). Nothing of Tauri here, so the failure paths are
//! tested without it: the window may only hide to the tray when a tray exists, otherwise closing
//! it must end the app (a frameless window with nothing behind it would leave a process nobody can
//! reach, which still keeps a second Quart from opening).

use std::fmt::Display;
use std::future::Future;
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseBehaviour {
    Hide,
    Close,
}

/// Hide to the tray while there is one and no quit was asked for; close otherwise.
pub fn close_behaviour(quit_requested: bool, has_tray: bool) -> CloseBehaviour {
    if !quit_requested && has_tray { CloseBehaviour::Hide } else { CloseBehaviour::Close }
}

/// An ordinary quit (the tray, the window): the queue is sent for up to this long.
pub const QUIT_DRAIN: Duration = Duration::from_millis(3000);
/// The whole quit, stop and send included, is cut after this.
pub const QUIT_LIMIT: Duration = Duration::from_millis(5000);
/// Windows ending the session: sending is cut shorter, so the stop is written well inside the limit.
pub const SESSION_END_DRAIN: Duration = Duration::from_millis(2500);
/// Windows offers to force the end after about 5 s: be done before that.
pub const SESSION_END_LIMIT: Duration = Duration::from_millis(4000);

pub struct QuitDeps {
    /// The tracker's shutdown: stops the timer at this instant, queues the open block, sends for
    /// so long. Begins at the call; the receiver hears when it is over, or closes if it broke off.
    pub shutdown: Box<dyn Fn(Duration) -> Receiver<()> + Send + Sync>,
    /// Once the shutdown is over (or cut): the tray goes. Must not wait for the main thread.
    pub done: Box<dyn Fn() + Send + Sync>,
    /// Asks the app to quit. Must not wait for the main thread.
    pub quit: Box<dyn Fn() + Send + Sync>,
    pub log: Box<dyn Fn(&str) + Send + Sync>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shutdown {
    NotAsked,
    Running,
    Over,
}

struct Flow {
    deps: QuitDeps,
    state: Mutex<Shutdown>,
    over: Condvar,
}

impl Flow {
    fn state(&self) -> MutexGuard<'_, Shutdown> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Every way the app ends stops the timer and queues what was counted first, once.
/// - [`before_exit`](Self::before_exit): an ordinary quit. Held until the shutdown is done, at
///   most [`QUIT_LIMIT`].
/// - [`session_end`](Self::session_end): Windows shuts down, restarts or logs off, and goes on as
///   soon as it has its answer: the caller waits for the shutdown, at most [`SESSION_END_LIMIT`].
#[derive(Clone)]
pub struct QuitFlow(Arc<Flow>);

impl QuitFlow {
    pub fn new(deps: QuitDeps) -> Self {
        Self(Arc::new(Flow { deps, state: Mutex::new(Shutdown::NotAsked), over: Condvar::new() }))
    }

    /// Whether the exit must be held: the app is asked to quit again once the shutdown is over.
    pub fn before_exit(&self) -> bool {
        if *self.0.state() == Shutdown::Over {
            return false;
        }
        self.begin(QUIT_DRAIN, QUIT_LIMIT);
        true
    }

    /// Returns once the shutdown is over: at once when it already was.
    pub fn session_end(&self) {
        self.begin(SESSION_END_DRAIN, SESSION_END_LIMIT);
        let waited = self.0.over.wait_timeout_while(self.0.state(), SESSION_END_LIMIT, |s| *s != Shutdown::Over);
        drop(waited.unwrap_or_else(PoisonError::into_inner));
    }

    /// True once the shutdown is over: the app may quit.
    pub fn finished(&self) -> bool {
        *self.0.state() == Shutdown::Over
    }

    fn begin(&self, drain: Duration, limit: Duration) {
        {
            let mut state = self.0.state();
            if *state != Shutdown::NotAsked {
                return;
            }
            *state = Shutdown::Running;
        }
        // Here and not in the thread: the timer stops at this instant.
        let shut = (self.0.deps.shutdown)(drain);
        let flow = self.0.clone();
        let finish = move || {
            match shut.recv_timeout(limit) {
                Ok(()) => {}
                Err(RecvTimeoutError::Timeout) => {
                    let ms = limit.as_millis();
                    (flow.deps.log)(&format!("The tracker shutdown did not finish within {ms} ms; quitting anyway"));
                }
                Err(RecvTimeoutError::Disconnected) => (flow.deps.log)("Tracker shutdown failed"),
            }
            *flow.state() = Shutdown::Over;
            flow.over.notify_all();
            (flow.deps.done)();
            (flow.deps.quit)();
        };
        let named = thread::Builder::new().name("quart-quit".into());
        if let Err(e) = named.spawn(finish) {
            // Without a thread to wait on, quitting comes first: what was counted is written as
            // soon as the shutdown begins, only the sending is lost.
            (self.0.deps.log)(&format!("The quit could not wait for the tracker: {e}"));
            *self.0.state() = Shutdown::Over;
            self.0.over.notify_all();
            (self.0.deps.done)();
            (self.0.deps.quit)();
        }
    }
}

/// "Stop tracking and quit": the quit never depends on the stop (quitting stops the timer again).
pub async fn stop_then_quit<E: Display>(stop: impl Future<Output = Result<(), E>>, quit: impl FnOnce(), log: impl Fn(&str)) {
    if let Err(e) = stop.await {
        log(&format!("Could not stop the timer before quitting: {e}"));
    }
    quit();
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc::{Sender, channel};
    use std::time::Instant;

    use super::*;

    #[test]
    fn a_failed_tracker_start_closing_the_window_quits_instead_of_hiding_it() {
        // No tray (the tracker or the tray failed to start): nowhere to come back to, so it
        // closes. The app ends with its last window, unless `before_exit` holds it.
        assert_eq!(close_behaviour(false, false), CloseBehaviour::Close);
    }

    #[test]
    fn with_a_tray_the_window_hides_to_it_until_a_quit_is_asked_for() {
        assert_eq!(close_behaviour(false, true), CloseBehaviour::Hide);
        assert_eq!(close_behaviour(true, true), CloseBehaviour::Close);
    }

    #[test]
    fn stop_tracking_and_quit_quits_even_when_the_stop_fails() {
        let wait = |work: std::pin::Pin<Box<dyn Future<Output = ()>>>| {
            tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(work);
        };
        let (tell, told) = channel();
        let log = tell.clone();
        wait(Box::pin(stop_then_quit(
            async { Err("disk full") },
            move || tell.send("quit".to_owned()).unwrap(),
            move |m| log.send(m.to_owned()).unwrap(),
        )));
        assert_eq!(told.iter().collect::<Vec<_>>(), ["Could not stop the timer before quitting: disk full", "quit"]);

        let (tell, told) = channel();
        let stopped = tell.clone();
        let stop = async move {
            tokio::task::yield_now().await;
            stopped.send("stop").unwrap();
            Ok::<_, String>(())
        };
        wait(Box::pin(stop_then_quit(stop, move || tell.send("quit").unwrap(), |m| panic!("{m}"))));
        assert_eq!(told.iter().collect::<Vec<_>>(), ["stop", "quit"]);
    }

    /// A fake app: `shutdown` is over when told to; everything the flow does is written down.
    struct Fake {
        flow: QuitFlow,
        /// Ends the shutdown when used, breaks it off when dropped.
        shutdowns: Receiver<(Duration, Sender<()>)>,
        seen: Receiver<String>,
    }

    fn fake() -> Fake {
        let (began, shutdowns) = channel();
        let (tell, seen) = channel();
        let say = |what: &'static str| {
            let tell = Mutex::new(tell.clone());
            Box::new(move || tell.lock().unwrap().send(what.to_owned()).unwrap())
        };
        let (done, quit) = (say("done"), say("quit"));
        let (began, tell) = (Mutex::new(began), Mutex::new(tell));
        let flow = QuitFlow::new(QuitDeps {
            shutdown: Box::new(move |drain| {
                let (over, wait) = channel();
                began.lock().unwrap().send((drain, over)).unwrap();
                wait
            }),
            done,
            quit,
            log: Box::new(move |m| tell.lock().unwrap().send(m.to_owned()).unwrap()),
        });
        Fake { flow, shutdowns, seen }
    }

    impl Fake {
        fn next(&self) -> String {
            self.seen.recv_timeout(Duration::from_secs(10)).unwrap()
        }
        /// Nothing more happened, and nothing will: the flow is over.
        fn nothing_else(&self) {
            thread::sleep(Duration::from_millis(50));
            assert!(self.seen.try_recv().is_err());
            assert!(self.shutdowns.try_recv().is_err());
        }
    }

    #[test]
    fn an_ordinary_quit_is_held_until_the_shutdown_is_over_and_then_passes() {
        let f = fake();
        assert!(f.flow.before_exit());
        let (drain, over) = f.shutdowns.try_recv().expect("the shutdown began at the call");
        assert_eq!(drain, QUIT_DRAIN);
        // Asked again meanwhile: held too, and nothing more is started.
        assert!(f.flow.before_exit());
        assert!(!f.flow.finished());
        f.nothing_else();
        over.send(()).unwrap();
        assert_eq!([f.next(), f.next()], ["done", "quit"]);
        assert!(f.flow.finished());
        // The quit that follows passes straight through, as does the end of the event loop.
        assert!(!f.flow.before_exit());
        f.flow.session_end();
        f.nothing_else();
    }

    #[test]
    fn the_end_of_the_windows_session_waits_for_the_shutdown_and_then_quits() {
        const { assert!(SESSION_END_LIMIT.as_millis() <= 5000, "Windows' patience before it offers to force the end") };
        let f = fake();
        let (flow, second) = (f.flow.clone(), f.flow.clone());
        let ending = thread::spawn(move || flow.session_end());
        let (drain, over) = f.shutdowns.recv_timeout(Duration::from_secs(10)).unwrap();
        assert_eq!(drain, SESSION_END_DRAIN);
        // The other window hears of it as well, and a quit comes in: one shutdown for all.
        let ending_too = thread::spawn(move || second.session_end());
        assert!(f.flow.before_exit());
        f.nothing_else();
        assert!(!ending.is_finished() && !ending_too.is_finished());
        over.send(()).unwrap();
        ending.join().unwrap();
        ending_too.join().unwrap();
        assert_eq!([f.next(), f.next()], ["done", "quit"]);
        assert!(!f.flow.before_exit());
        f.nothing_else();
    }

    #[test]
    fn the_session_ending_during_an_ordinary_quit_waits_for_that_same_shutdown() {
        let f = fake();
        assert!(f.flow.before_exit());
        let (_, over) = f.shutdowns.try_recv().unwrap();
        let flow = f.flow.clone();
        let ending = thread::spawn(move || flow.session_end());
        f.nothing_else();
        assert!(!ending.is_finished());
        over.send(()).unwrap();
        ending.join().unwrap();
        assert_eq!([f.next(), f.next()], ["done", "quit"]);
    }

    #[test]
    fn a_shutdown_that_takes_too_long_is_cut_at_the_limit_and_the_app_quits_anyway() {
        let f = fake();
        let asked = Instant::now();
        f.flow.session_end();
        let took = asked.elapsed();
        assert!(took >= SESSION_END_LIMIT && took < SESSION_END_LIMIT + Duration::from_secs(1), "{took:?}");
        assert!(f.next().contains("did not finish"));
        assert_eq!([f.next(), f.next()], ["done", "quit"]);
        assert!(!f.flow.before_exit());
    }

    #[test]
    fn a_failing_shutdown_is_logged_and_the_app_still_quits() {
        let f = fake();
        assert!(f.flow.before_exit());
        drop(f.shutdowns.try_recv().unwrap());
        assert_eq!([f.next(), f.next(), f.next()], ["Tracker shutdown failed", "done", "quit"]);
    }
}
