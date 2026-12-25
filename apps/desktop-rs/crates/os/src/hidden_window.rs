//! A window nobody sees, on a thread of its own: somewhere for Windows to send its messages
//! without waiting on the interface or on the engine.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::mpsc;
use std::thread::{self, JoinHandle};

use quart_core::ports::PortError;
use windows::Win32::Foundation::{ERROR_CLASS_ALREADY_EXISTS, GetLastError, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, HWND_MESSAGE, MSG, PostThreadMessageW,
    RegisterClassW, WINDOW_EX_STYLE, WINDOW_STYLE, WM_CLOSE, WM_QUIT, WNDCLASSW,
};
use windows::core::{Error, PCWSTR, w};

/// What is done with the window's messages. It lives on the window's thread and goes before the
/// window does, so what it registered for that window is undone in its `Drop`.
pub(crate) trait Listener {
    /// The answer to a message; `None` leaves it to Windows.
    fn hear(&self, window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> Option<LRESULT>;
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum Kind {
    /// Hears only what is sent to it by name; broadcasts pass it by.
    MessageOnly,
    /// Hears what Windows tells every program. Never shown.
    TopLevel,
}

/// Dropping it ends the listener, the window and the thread, and waits for that.
pub(crate) struct HiddenWindow {
    thread: Option<JoinHandle<()>>,
    opened: Opened,
}

#[derive(Clone, Copy)]
struct Opened {
    thread_id: u32,
    #[cfg(test)]
    window: isize,
}

impl HiddenWindow {
    /// Returns once the window is there and `attach`, called on its thread, has given its listener.
    pub(crate) fn open<L: Listener + 'static>(
        thread_name: &str,
        kind: Kind,
        attach: impl FnOnce(HWND) -> Result<L, PortError> + Send + 'static,
    ) -> Result<Self, PortError> {
        let (tell, told) = mpsc::channel();
        let thread = thread::Builder::new().name(thread_name.to_owned()).spawn(move || live(kind, attach, &tell))?;
        match told.recv() {
            Ok(Ok(opened)) => Ok(Self { thread: Some(thread), opened }),
            Ok(Err(error)) => Err(error),
            Err(_) => Err("the hidden window's thread ended early".into()),
        }
    }

    #[cfg(test)]
    pub(crate) fn window(&self) -> HWND {
        HWND(self.opened.window as *mut _)
    }
}

impl Drop for HiddenWindow {
    fn drop(&mut self) {
        let Some(thread) = self.thread.take().filter(|t| !t.is_finished()) else { return };
        // SAFETY: takes plain values; the thread is ours, still runs, and has a message queue.
        let asked = unsafe { PostThreadMessageW(self.opened.thread_id, WM_QUIT, WPARAM(0), LPARAM(0)) };
        // A listener may own its own window: a thread can't wait for itself.
        if asked.is_ok() && thread.thread().id() != thread::current().id() {
            let _ = thread.join();
        }
    }
}

thread_local! {
    /// The listener of this thread's window. Windows calls a window's procedure on the thread that
    /// made it, so nothing is shared.
    static LISTENER: RefCell<Option<Rc<dyn Listener>>> = const { RefCell::new(None) };
}

/// The thread's whole life.
fn live<L: Listener + 'static>(
    kind: Kind,
    attach: impl FnOnce(HWND) -> Result<L, PortError>,
    tell: &mpsc::Sender<Result<Opened, PortError>>,
) {
    let opened = Window::create(kind).map_err(PortError::from).and_then(|window| {
        let listener = attach(window.0)?;
        Ok((window, listener))
    });
    let (window, listener) = match opened {
        Ok(opened) => opened,
        Err(error) => {
            let _ = tell.send(Err(error));
            return;
        }
    };
    LISTENER.set(Some(Rc::new(listener)));
    let _ = tell.send(Ok(Opened {
        // SAFETY: no arguments, always succeeds.
        thread_id: unsafe { GetCurrentThreadId() },
        #[cfg(test)]
        window: window.0.0 as isize,
    }));

    let mut message = MSG::default();
    // SAFETY: `message` is a live MSG of this thread; 0 is WM_QUIT and -1 an error, both the end.
    while unsafe { GetMessageW(&mut message, None, 0, 0) }.0 > 0 {
        // SAFETY: `message` was just filled by GetMessageW.
        unsafe { DispatchMessageW(&message) };
    }

    drop(LISTENER.take());
    drop(window);
}

/// A window of the current thread, destroyed with its owner.
struct Window(HWND);

impl Window {
    fn create(kind: Kind) -> Result<Self, Error> {
        const CLASS: PCWSTR = w!("QuartHiddenWindow");
        // SAFETY: no name asks for this program's own module, which is never unloaded.
        let module = HINSTANCE::from(unsafe { GetModuleHandleW(None) }?);
        let class = WNDCLASSW { lpfnWndProc: Some(procedure), hInstance: module, lpszClassName: CLASS, ..WNDCLASSW::default() };
        // SAFETY: `class` is filled in, and its name and procedure live as long as the program.
        // The class stays registered; a second window finds it there. The error is read at once.
        if unsafe { RegisterClassW(&class) == 0 && GetLastError() != ERROR_CLASS_ALREADY_EXISTS } {
            return Err(Error::from_thread());
        }
        let parent = match kind {
            Kind::MessageOnly => Some(HWND_MESSAGE),
            Kind::TopLevel => None,
        };
        // No style: not visible, and nothing here ever shows it.
        let (style, extended) = (WINDOW_STYLE::default(), WINDOW_EX_STYLE::default());
        // SAFETY: the class is registered above, the texts are constants, and no pointer is kept.
        let window =
            unsafe { CreateWindowExW(extended, CLASS, w!("Quart"), style, 0, 0, 0, 0, parent, None, Some(module), None) }?;
        Ok(Self(window))
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        // SAFETY: the window was made on this thread and is destroyed only here.
        let _ = unsafe { DestroyWindow(self.0) };
    }
}

extern "system" fn procedure(window: HWND, message: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    // The borrow ends before the call: a listener may make Windows send this window another message.
    let listener = LISTENER.with_borrow(Clone::clone);
    if let Some(answer) = listener.and_then(|l| l.hear(window, message, wparam, lparam)) {
        return answer;
    }
    if message == WM_CLOSE {
        // Another program asking politely must not leave the thread without its window.
        return LRESULT(0);
    }
    // SAFETY: passes on what Windows just gave, for that same window.
    unsafe { DefWindowProcW(window, message, wparam, lparam) }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use windows::Win32::UI::WindowsAndMessaging::{IsWindow, IsWindowVisible, SendMessageW, WM_APP};

    use super::*;

    struct Echo(Arc<AtomicBool>);

    impl Listener for Echo {
        fn hear(&self, _: HWND, message: u32, wparam: WPARAM, _: LPARAM) -> Option<LRESULT> {
            (message == WM_APP).then(|| LRESULT(wparam.0 as isize + 1))
        }
    }

    impl Drop for Echo {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    fn exists(window: HWND) -> bool {
        // SAFETY: accepts any value.
        unsafe { IsWindow(Some(window)) }.as_bool()
    }

    #[test]
    fn it_answers_and_ends_with_its_owner() {
        for kind in [Kind::MessageOnly, Kind::TopLevel] {
            let gone = Arc::new(AtomicBool::new(false));
            let mark = gone.clone();
            let hidden = HiddenWindow::open("test", kind, move |_| Ok(Echo(mark))).unwrap();
            let window = hidden.window();
            // SAFETY: this test's own window.
            unsafe {
                assert_eq!(SendMessageW(window, WM_APP, Some(WPARAM(41)), None), LRESULT(42));
                assert!(!IsWindowVisible(window).as_bool());
                SendMessageW(window, WM_CLOSE, None, None);
            }
            assert!(exists(window), "a WM_CLOSE from outside closed it");
            drop(hidden);
            assert!(gone.load(Ordering::SeqCst));
            assert!(!exists(window));
        }
    }

    #[test]
    fn a_failed_start_leaves_no_window() {
        let (tell, told) = mpsc::channel();
        let opened = HiddenWindow::open("test", Kind::TopLevel, move |window| {
            tell.send(window.0 as isize).unwrap();
            Err::<Echo, _>("registration failed".into())
        });
        assert_eq!(opened.err().unwrap().to_string(), "registration failed");
        // The thread tells of the failure after the window is gone.
        assert!(!exists(HWND(told.recv().unwrap() as *mut _)));
    }
}
