//! Whether the keyboard or the mouse is being used, while the timer runs.
//!
//! Windows tells a hidden window of each key press and mouse move (Raw Input), and of a pen or a
//! finger on the screen, which count as the mouse. Only the kind of device is asked for: which key,
//! which button and where the pointer is are never read.

use std::cell::{Cell, RefCell};

use quart_core::ports::{InputHook, InputKind, OnInput, PortError};
use quart_core::time::{Clock, Ms, SECOND_MS, SystemClock};
use tokio::sync::mpsc::UnboundedSender;
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::UI::Input::{
    GetRawInputData, HRAWINPUT, RAWINPUTDEVICE, RAWINPUTDEVICE_FLAGS, RAWINPUTHEADER, RID_HEADER, RIDEV_INPUTSINK, RIDEV_REMOVE,
    RIM_TYPEHID, RIM_TYPEKEYBOARD, RIM_TYPEMOUSE, RegisterRawInputDevices,
};
use windows::Win32::UI::WindowsAndMessaging::WM_INPUT;

use crate::deliver::{Delivery, deliver};
use crate::hidden_window::{HiddenWindow, Kind, Listener};

/// Create and use it on the engine's thread (it needs its `LocalSet`).
///
/// One at a time per program: Windows keeps one registration per kind of device.
#[derive(Default)]
pub struct RawInputHook {
    running: RefCell<Option<Running>>,
}

/// Nothing is delivered from the moment it is dropped; then the registration and the thread end.
struct Running {
    _delivery: Delivery,
    _window: HiddenWindow,
}

impl RawInputHook {
    pub fn new() -> Self {
        Self::default()
    }
}

impl InputHook for RawInputHook {
    fn start(&self, on_input: OnInput) -> Result<(), PortError> {
        if self.running.borrow().is_some() {
            return Ok(());
        }
        let (signals, delivery) = deliver(move |(kind, at)| on_input(kind, at));
        let window = HiddenWindow::open("quart-input", Kind::MessageOnly, move |window| {
            Ok(InputListener { signals: Signals::new(signals), _registration: Registration::new(window)? })
        })?;
        self.running.replace(Some(Running { _delivery: delivery, _window: window }));
        Ok(())
    }

    fn stop(&self) {
        drop(self.running.take());
    }
}

struct InputListener {
    signals: Signals,
    _registration: Registration,
}

impl Listener for InputListener {
    fn hear(&self, _: HWND, message: u32, _: WPARAM, lparam: LPARAM) -> Option<LRESULT> {
        if message == WM_INPUT
            && let Some(kind) = kind_of(HRAWINPUT(lparam.0 as *mut _))
        {
            self.signals.note(kind, SystemClock.now());
        }
        // Windows frees the input when the message comes back to it.
        None
    }
}

/// The kind of device an input came from: its header, never its data.
fn kind_of(input: HRAWINPUT) -> Option<InputKind> {
    const SIZE: u32 = size_of::<RAWINPUTHEADER>() as u32;
    let mut header = RAWINPUTHEADER::default();
    let mut size = SIZE;
    // SAFETY: `header` is writable and `size` is its size; a stale `input` gives an error.
    let read = unsafe { GetRawInputData(input, RID_HEADER, Some((&raw mut header).cast()), &mut size, SIZE) };
    if read == SIZE { kind_from(header.dwType) } else { None }
}

fn kind_from(device: u32) -> Option<InputKind> {
    match device {
        t if t == RIM_TYPEKEYBOARD.0 => Some(InputKind::Keyboard),
        // Of the other devices, only pens and touchscreens are registered.
        t if t == RIM_TYPEMOUSE.0 || t == RIM_TYPEHID.0 => Some(InputKind::Mouse),
        _ => None,
    }
}

/// Lets through one signal per second and kind.
struct Signals {
    to: UnboundedSender<(InputKind, Ms)>,
    last_keyboard: Cell<Option<Ms>>,
    last_mouse: Cell<Option<Ms>>,
}

impl Signals {
    fn new(to: UnboundedSender<(InputKind, Ms)>) -> Self {
        Self { to, last_keyboard: Cell::new(None), last_mouse: Cell::new(None) }
    }

    fn note(&self, kind: InputKind, at: Ms) {
        let last = match kind {
            InputKind::Keyboard => &self.last_keyboard,
            InputKind::Mouse => &self.last_mouse,
        };
        let second = Some(at.div_euclid(SECOND_MS));
        if last.replace(second) != second {
            let _ = self.to.send((kind, at));
        }
    }
}

/// A kind of device, as USB names it: a usage page and a usage in it.
type Usage = (u16, u16);
/// A touchpad is told as a mouse.
const MOUSE_AND_KEYBOARD: &[Usage] = &[(0x01, 0x02), (0x01, 0x06)];
/// A pen on a tablet, a pen on the screen, a finger on the screen.
const PEN_AND_TOUCH: &[Usage] = &[(0x0D, 0x01), (0x0D, 0x02), (0x0D, 0x04)];

/// What a window is told of, wherever the input goes.
struct Registration;

impl Registration {
    fn new(window: HWND) -> Result<Self, PortError> {
        register(MOUSE_AND_KEYBOARD, RIDEV_INPUTSINK, window)?;
        let registration = Self;
        // Almost everyone also has a mouse and a keyboard: they still count without these.
        if let Err(e) = register(PEN_AND_TOUCH, RIDEV_INPUTSINK, window) {
            log::warn!("a pen or a touchscreen goes unnoticed: {e}");
        }
        Ok(registration)
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        // Windows wants no window here. Should it fail, the window is about to go anyway.
        let _ = register(MOUSE_AND_KEYBOARD, RIDEV_REMOVE, HWND::default());
        let _ = register(PEN_AND_TOUCH, RIDEV_REMOVE, HWND::default());
    }
}

fn register(devices: &[Usage], flags: RAWINPUTDEVICE_FLAGS, window: HWND) -> windows::core::Result<()> {
    let devices: Vec<_> = devices
        .iter()
        .map(|(page, usage)| RAWINPUTDEVICE { usUsagePage: *page, usUsage: *usage, dwFlags: flags, hwndTarget: window })
        .collect();
    // SAFETY: the list lives through the call and the size is that of its elements.
    unsafe { RegisterRawInputDevices(&devices, size_of::<RAWINPUTDEVICE>() as u32) }
}

#[cfg(test)]
mod tests {
    use quart_core::time::parse_iso;
    use tokio::sync::mpsc::{UnboundedReceiver, unbounded_channel};

    use super::*;

    fn signals() -> (Signals, UnboundedReceiver<(InputKind, Ms)>) {
        let (to, sent) = unbounded_channel();
        (Signals::new(to), sent)
    }

    fn all(sent: &mut UnboundedReceiver<(InputKind, Ms)>) -> Vec<(InputKind, Ms)> {
        std::iter::from_fn(|| sent.try_recv().ok()).collect()
    }

    #[test]
    fn a_signal_is_a_kind_and_an_instant() {
        let (signals, mut sent) = signals();
        let at = parse_iso("2026-11-08T09:00:00.000Z").unwrap();
        signals.note(InputKind::Keyboard, at);
        signals.note(InputKind::Mouse, at + 1_500);
        assert_eq!(all(&mut sent), [(InputKind::Keyboard, at), (InputKind::Mouse, at + 1_500)]);
    }

    #[test]
    fn a_flood_gives_one_signal_per_second_and_kind() {
        let (signals, mut sent) = signals();
        let mut at = parse_iso("2026-11-08T09:00:00.000Z").unwrap();
        for _ in 0..50 {
            at += 10;
            signals.note(InputKind::Mouse, at);
        }
        signals.note(InputKind::Keyboard, at);
        let kinds = |sent: &mut _| all(sent).into_iter().map(|(kind, _)| kind).collect::<Vec<_>>();
        assert_eq!(kinds(&mut sent), [InputKind::Mouse, InputKind::Keyboard]);
        signals.note(InputKind::Mouse, at + 1_000);
        assert_eq!(kinds(&mut sent), [InputKind::Mouse]);
    }

    #[test]
    fn a_pen_or_a_finger_counts_as_the_mouse() {
        assert_eq!(kind_from(RIM_TYPEKEYBOARD.0), Some(InputKind::Keyboard));
        assert_eq!(kind_from(RIM_TYPEMOUSE.0), Some(InputKind::Mouse));
        assert_eq!(kind_from(RIM_TYPEHID.0), Some(InputKind::Mouse));
        assert_eq!(kind_from(3), None);
    }

    #[test]
    fn an_input_that_can_not_be_read_is_nothing() {
        assert_eq!(kind_of(HRAWINPUT::default()), None);
    }
}
