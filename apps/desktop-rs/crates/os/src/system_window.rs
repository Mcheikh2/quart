//! What Windows tells every top-level window: sleep, lock, setting changes, the end of the
//! session. A hidden window on a thread of its own hears it, so nothing waits on the interface.

use std::cell::Cell;
use std::rc::Rc;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, mpsc};
use std::time::Duration;

use quart_core::i18n::{Locale, t};
use quart_core::ports::{PortError, PowerEvent, PowerMonitor};
use quart_core::schedule::Guard;
use tokio::sync::mpsc::UnboundedSender;
use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Power::{HPOWERNOTIFY, RegisterSuspendResumeNotification, UnregisterSuspendResumeNotification};
use windows::Win32::System::RemoteDesktop::{
    NOTIFY_FOR_THIS_SESSION, WTSRegisterSessionNotification, WTSUnRegisterSessionNotification,
};
use windows::Win32::System::Shutdown::{ShutdownBlockReasonCreate, ShutdownBlockReasonDestroy};
use windows::Win32::UI::WindowsAndMessaging::{
    DEVICE_NOTIFY_WINDOW_HANDLE, PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND, WM_ENDSESSION, WM_POWERBROADCAST, WM_QUERYENDSESSION,
    WM_SETTINGCHANGE, WM_THEMECHANGED, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
};
use windows::core::HSTRING;

use crate::deliver::deliver;
use crate::hidden_window::{HiddenWindow, Kind, Listener};
use crate::system::display_language;

/// Called on the hidden window's thread.
pub struct SystemHandlers {
    pub power: Box<dyn Fn(PowerEvent) + Send>,
    /// A setting changed: the taskbar's theme may have.
    pub settings_changed: Box<dyn Fn() + Send>,
    /// Windows is ending the session (shutdown, restart, log-off). Called once; Windows goes on
    /// once it returns, so what must be written is written before.
    pub session_end: Box<dyn Fn() + Send>,
}

/// The hidden window. Dropping it closes the window and ends its thread, once a handler that is
/// running has returned.
pub struct SystemWindow {
    _window: HiddenWindow,
}

impl SystemWindow {
    pub fn open(handlers: SystemHandlers) -> Result<Self, PortError> {
        let attach = move |window| {
            Ok(SystemListener {
                handlers,
                ending: Cell::new(false),
                // The end of the session is worth hearing even without these.
                _sleep: SleepNotices::new(window).inspect_err(|e| log::warn!("sleep may go unnoticed: {e}")).ok(),
                _lock: LockNotices::new(window).inspect_err(|e| log::warn!("the lock screen goes unnoticed: {e}")).ok(),
            })
        };
        Ok(Self { _window: HiddenWindow::open("quart-system", Kind::TopLevel, attach)? })
    }
}

struct SystemListener {
    handlers: SystemHandlers,
    ending: Cell<bool>,
    _sleep: Option<SleepNotices>,
    _lock: Option<LockNotices>,
}

impl Listener for SystemListener {
    fn hear(&self, window: HWND, message: u32, wparam: WPARAM, _: LPARAM) -> Option<LRESULT> {
        const YES: LRESULT = LRESULT(1);
        const DONE: LRESULT = LRESULT(0);
        // Every code used here is a 32-bit number.
        let code = wparam.0 as u32;
        match message {
            WM_POWERBROADCAST => {
                match code {
                    PBT_APMSUSPEND => (self.handlers.power)(PowerEvent::Suspend),
                    PBT_APMRESUMEAUTOMATIC => (self.handlers.power)(PowerEvent::Resume),
                    _ => {}
                }
                Some(YES)
            }
            WM_WTSSESSION_CHANGE => {
                match code {
                    WTS_SESSION_LOCK => (self.handlers.power)(PowerEvent::LockScreen),
                    WTS_SESSION_UNLOCK => (self.handlers.power)(PowerEvent::UnlockScreen),
                    _ => {}
                }
                Some(DONE)
            }
            WM_SETTINGCHANGE | WM_THEMECHANGED => {
                (self.handlers.settings_changed)();
                None
            }
            // Only a question: another program may still say no.
            WM_QUERYENDSESSION => Some(YES),
            WM_ENDSESSION => {
                if wparam.0 != 0 && !self.ending.replace(true) {
                    let _reason = BlockReason::new(window);
                    (self.handlers.session_end)();
                }
                Some(DONE)
            }
            _ => None,
        }
    }
}

/// Asks to be told of sleep by name: a computer with "modern standby" doesn't broadcast it.
/// (One without may then tell twice, which changes nothing for who listens.)
struct SleepNotices(HPOWERNOTIFY);

impl SleepNotices {
    fn new(window: HWND) -> windows::core::Result<Self> {
        // SAFETY: the window is this thread's, and stays until after this is dropped.
        unsafe { RegisterSuspendResumeNotification(HANDLE(window.0), DEVICE_NOTIFY_WINDOW_HANDLE) }.map(Self)
    }
}

impl Drop for SleepNotices {
    fn drop(&mut self) {
        // SAFETY: the registration above, ended once.
        let _ = unsafe { UnregisterSuspendResumeNotification(self.0) };
    }
}

struct LockNotices(HWND);

impl LockNotices {
    fn new(window: HWND) -> windows::core::Result<Self> {
        // SAFETY: the window is this thread's, and stays until after this is dropped.
        unsafe { WTSRegisterSessionNotification(window, NOTIFY_FOR_THIS_SESSION) }.map(|()| Self(window))
    }
}

impl Drop for LockNotices {
    fn drop(&mut self) {
        // SAFETY: the window registered above, still there.
        let _ = unsafe { WTSUnRegisterSessionNotification(self.0) };
    }
}

/// What Windows shows beside Quart's name, should the end of the session have to wait for it.
struct BlockReason(HWND);

impl BlockReason {
    fn new(window: HWND) -> Self {
        let text = t(Locale::pick(&display_language()), "desktop.tray.stopAndQuit", &[]);
        // SAFETY: the window is this thread's; Windows copies the text. Without it all still works.
        let _ = unsafe { ShutdownBlockReasonCreate(window, &HSTRING::from(text)) };
        Self(window)
    }
}

impl Drop for BlockReason {
    fn drop(&mut self) {
        // SAFETY: the same window, on its own thread.
        let _ = unsafe { ShutdownBlockReasonDestroy(self.0) };
    }
}

/* ---------- to the engine ---------- */

/// Windows sleeps 2 s after telling, ready or not.
const SUSPEND_WAIT: Duration = Duration::from_millis(1_500);

/// An event on its way to a listener, and who waits until it was heard.
type Told = (PowerEvent, mpsc::Sender<()>);

/// The engine's side of the power events; stays on the engine's thread (it needs its `LocalSet`).
pub struct PowerEvents {
    listeners: Listeners,
}

#[derive(Clone, Default)]
struct Listeners(Arc<Mutex<Vec<UnboundedSender<Told>>>>);

impl Listeners {
    fn lock(&self) -> MutexGuard<'_, Vec<UnboundedSender<Told>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The handler to give the hidden window, and the monitor to give the tracker.
///
/// The handler waits (briefly) until the engine has dealt with a `Suspend`: once it returns the
/// computer sleeps, and an engine that only heard of it on waking would count the night.
pub fn power_events() -> (Box<dyn Fn(PowerEvent) + Send>, PowerEvents) {
    let listeners = Listeners::default();
    let events = PowerEvents { listeners: listeners.clone() };
    let handler = move |event| {
        let (heard, all_heard) = mpsc::channel();
        for listener in listeners.lock().iter() {
            let _ = listener.send((event, heard.clone()));
        }
        drop(heard);
        if event == PowerEvent::Suspend {
            // Nothing is ever sent: the wait ends when the last `heard` is dropped.
            let _ = all_heard.recv_timeout(SUSPEND_WAIT);
        }
    };
    (Box::new(handler), events)
}

impl PowerMonitor for PowerEvents {
    fn listen(&self, listener: Rc<dyn Fn(PowerEvent)>) -> Guard {
        // `_heard` goes once the listener has returned.
        let (sender, delivery) = deliver(move |(event, _heard): Told| listener(event));
        self.listeners.lock().push(sender.clone());
        let listeners = self.listeners.clone();
        Guard::new(move || {
            listeners.lock().retain(|other| !other.same_channel(&sender));
            drop(delivery);
        })
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::time::Instant;

    use quart_core::testing::{run, yield_all};
    use windows::Win32::UI::WindowsAndMessaging::{PBT_APMPOWERSTATUSCHANGE, PBT_APMRESUMESUSPEND, SendMessageW};

    use super::*;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Heard {
        Power(PowerEvent),
        Settings,
        SessionEnd,
    }

    fn opened() -> (SystemWindow, mpsc::Receiver<Heard>) {
        let (tell, told) = mpsc::channel();
        let (power, settings, end) = (tell.clone(), tell.clone(), tell);
        let handlers = SystemHandlers {
            power: Box::new(move |e| power.send(Heard::Power(e)).unwrap()),
            settings_changed: Box::new(move || settings.send(Heard::Settings).unwrap()),
            session_end: Box::new(move || end.send(Heard::SessionEnd).unwrap()),
        };
        (SystemWindow::open(handlers).unwrap(), told)
    }

    /// Sends a message to this test's own window, and only there.
    fn send(window: &SystemWindow, message: u32, wparam: u32) -> isize {
        // SAFETY: the window is alive, and the messages used carry no pointer.
        unsafe { SendMessageW(window._window.window(), message, Some(WPARAM(wparam as usize)), None) }.0
    }

    #[test]
    fn sleep_and_lock_are_told() {
        let (window, told) = opened();
        assert_eq!(send(&window, WM_POWERBROADCAST, PBT_APMSUSPEND), 1);
        send(&window, WM_POWERBROADCAST, PBT_APMRESUMEAUTOMATIC);
        // Follows the automatic one when a person woke the computer: the same waking.
        send(&window, WM_POWERBROADCAST, PBT_APMRESUMESUSPEND);
        send(&window, WM_POWERBROADCAST, PBT_APMPOWERSTATUSCHANGE);
        send(&window, WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK);
        send(&window, WM_WTSSESSION_CHANGE, WTS_SESSION_UNLOCK);
        drop(window);
        let power: Vec<_> = told.iter().filter(|heard| *heard != Heard::Settings).collect();
        let expected = [PowerEvent::Suspend, PowerEvent::Resume, PowerEvent::LockScreen, PowerEvent::UnlockScreen];
        assert_eq!(power, expected.map(Heard::Power));
    }

    #[test]
    fn a_changed_setting_is_told() {
        let (window, told) = opened();
        send(&window, WM_SETTINGCHANGE, 0);
        send(&window, WM_THEMECHANGED, 0);
        drop(window);
        // At least: the person may change a setting during the test.
        assert!(told.iter().filter(|heard| *heard == Heard::Settings).count() >= 2);
    }

    #[test]
    fn the_end_of_the_session_is_told_once_and_only_when_it_is_real() {
        let (window, told) = opened();
        assert_eq!(send(&window, WM_QUERYENDSESSION, 0), 1);
        // Another program refused: nothing ends.
        send(&window, WM_ENDSESSION, 0);
        let ends = |told: &mpsc::Receiver<Heard>| told.try_iter().filter(|heard| *heard == Heard::SessionEnd).count();
        assert_eq!(ends(&told), 0);
        assert_eq!(send(&window, WM_QUERYENDSESSION, 0), 1);
        send(&window, WM_ENDSESSION, 1);
        assert_eq!(ends(&told), 1);
        send(&window, WM_ENDSESSION, 1);
        assert_eq!(ends(&told), 0);
    }

    #[test]
    fn windows_waits_for_the_end_of_the_session_to_be_handled() {
        let (done, was_done) = mpsc::channel();
        let window = SystemWindow::open(SystemHandlers {
            power: Box::new(|_| ()),
            settings_changed: Box::new(|| ()),
            session_end: Box::new(move || {
                std::thread::sleep(Duration::from_millis(100));
                done.send(()).unwrap();
            }),
        })
        .unwrap();
        send(&window, WM_ENDSESSION, 1);
        assert_eq!(was_done.try_recv(), Ok(()));
    }

    #[test]
    fn dropping_the_window_ends_its_handlers() {
        let (window, told) = opened();
        drop(window);
        // The handlers held the only senders.
        assert_eq!(told.iter().filter(|heard| *heard != Heard::Settings).count(), 0);
    }

    #[test]
    fn events_reach_every_listener_until_its_guard_is_dropped() {
        run(async {
            let (handler, events) = power_events();
            let seen = Rc::new(RefCell::new(Vec::new()));
            let listen = |name: &'static str| {
                let seen = seen.clone();
                events.listen(Rc::new(move |event| seen.borrow_mut().push((name, event))))
            };
            let first = listen("first");
            let _second = listen("second");
            handler(PowerEvent::LockScreen);
            yield_all().await;
            assert_eq!(seen.take(), [("first", PowerEvent::LockScreen), ("second", PowerEvent::LockScreen)]);
            // Already on its way when the guard goes: not delivered either.
            handler(PowerEvent::UnlockScreen);
            drop(first);
            handler(PowerEvent::Resume);
            yield_all().await;
            assert_eq!(seen.take(), [("second", PowerEvent::UnlockScreen), ("second", PowerEvent::Resume)]);
        });
    }

    /// Sends `Suspend` from another thread, as the hidden window does; when it was done waiting.
    fn suspend(handler: Box<dyn Fn(PowerEvent) + Send>) -> tokio::sync::oneshot::Receiver<Instant> {
        let (tell, told) = tokio::sync::oneshot::channel();
        std::thread::spawn(move || {
            handler(PowerEvent::Suspend);
            tell.send(Instant::now()).unwrap();
        });
        told
    }

    #[test]
    fn the_computer_sleeps_only_once_the_engine_has_heard() {
        run(async {
            let (handler, events) = power_events();
            let heard = Rc::new(Cell::new(None));
            let mark = heard.clone();
            let _guard = events.listen(Rc::new(move |_| {
                std::thread::sleep(Duration::from_millis(50));
                mark.set(Some(Instant::now()));
            }));
            let slept = suspend(handler).await.unwrap();
            assert!(slept >= heard.get().unwrap());
        });
    }

    #[test]
    fn a_busy_engine_or_none_does_not_hold_the_computer() {
        run(async {
            let (handler, events) = power_events();
            let start = Instant::now();
            // Nobody listens.
            let after = suspend(handler).await.unwrap() - start;
            assert!(after < SUSPEND_WAIT, "{after:?}");

            let (handler, events_too) = power_events();
            let _guard = events_too.listen(Rc::new(|_| ()));
            let start = Instant::now();
            let slept = suspend(handler);
            // The engine's thread is stuck, not merely waiting.
            std::thread::sleep(SUSPEND_WAIT + Duration::from_secs(1));
            let after = slept.await.unwrap() - start;
            assert!(after >= SUSPEND_WAIT && after < SUSPEND_WAIT + Duration::from_secs(1), "{after:?}");
            drop(events);
        });
    }
}
