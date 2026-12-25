//! The input hook against Windows itself. Alone in its program: Windows keeps one registration
//! per program and kind of device.
#![cfg(windows)]

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use quart_core::ports::{InputHook, InputKind};
use quart_core::testing::run;
use quart_core::time::{Clock, Ms, SystemClock};
use quart_os::RawInputHook;
use windows::Win32::System::Threading::{GR_USEROBJECTS, GetCurrentProcess, GetGuiResources, GetProcessHandleCount};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP, MOUSEEVENTF_MOVE, MOUSEINPUT, SendInput,
    VIRTUAL_KEY,
};
use windows::Win32::UI::Input::{GetRegisteredRawInputDevices, RAWINPUTDEVICE, RIDEV_INPUTSINK};

fn alone() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    TURN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What this program asked Windows to be told of: usage, whether in the background, and its window.
fn registered() -> Vec<(u16, u16, bool, isize)> {
    let mut devices = [RAWINPUTDEVICE::default(); 8];
    let mut room = devices.len() as u32;
    // SAFETY: `devices` has room for `room` of them.
    let count =
        unsafe { GetRegisteredRawInputDevices(Some(devices.as_mut_ptr()), &mut room, size_of::<RAWINPUTDEVICE>() as u32) };
    let all = devices.iter().take(count as usize);
    let mut all: Vec<_> =
        all.map(|d| (d.usUsagePage, d.usUsage, d.dwFlags.contains(RIDEV_INPUTSINK), d.hwndTarget.0 as isize)).collect();
    all.sort_unstable();
    all
}

#[test]
fn it_listens_from_start_to_stop_only() {
    let _alone = alone();
    run(async {
        let hook = RawInputHook::new();
        hook.stop();
        assert_eq!(registered(), []);
        for _ in 0..2 {
            hook.start(Rc::new(|_, _| ())).unwrap();
            let listening = registered();
            // The mouse, the keyboard, a pen beside the screen, a pen on it, a finger on it.
            let kinds: Vec<_> = listening.iter().map(|(page, usage, ..)| (*page, *usage)).collect();
            assert_eq!(kinds, [(1, 2), (1, 6), (13, 1), (13, 2), (13, 4)]);
            let window = listening[0].3;
            assert!(window != 0 && listening.iter().all(|(_, _, in_background, to)| *in_background && *to == window));
            // A second start is the same one.
            hook.start(Rc::new(|_, _| panic!("the second listener was called"))).unwrap();
            assert_eq!(registered(), listening);
            hook.stop();
            hook.stop();
            assert_eq!(registered(), []);
        }
    });
}

#[test]
fn dropping_it_stops_it() {
    let _alone = alone();
    run(async {
        let hook = RawInputHook::new();
        hook.start(Rc::new(|_, _| ())).unwrap();
        assert_ne!(registered(), []);
        drop(hook);
        assert_eq!(registered(), []);
    });
}

/// How many windows (and the like), and how many threads, files and the like, this program holds.
fn handles() -> (u32, u32) {
    let mut others = 0;
    // SAFETY: this program's own handle, which needs no closing; `others` is writable.
    unsafe {
        GetProcessHandleCount(GetCurrentProcess(), &mut others).unwrap();
        (GetGuiResources(GetCurrentProcess(), GR_USEROBJECTS), others)
    }
}

#[test]
fn starting_and_stopping_leaves_nothing_behind() {
    let _alone = alone();
    run(async {
        let hook = RawInputHook::new();
        let turn = || {
            hook.start(Rc::new(|_, _| ())).unwrap();
            hook.stop();
        };
        // The first ones may load what Windows then keeps.
        (0..5).for_each(|_| turn());
        let (windows, others) = handles();
        (0..50).for_each(|_| turn());
        let (windows_after, others_after) = handles();
        assert_eq!(windows_after, windows);
        // Windows opens and closes a few of its own meanwhile.
        assert!(others_after < others + 25, "{others} then {others_after}");
    });
}

fn send(input: INPUT) {
    // SAFETY: one filled-in input and its size.
    assert_eq!(unsafe { SendInput(&[input], size_of::<INPUT>() as i32) }, 1);
}

/// A key no keyboard has, pressed and released: no program does anything with it.
fn unassigned_key() {
    for flags in [Default::default(), KEYEVENTF_KEYUP] {
        let ki = KEYBDINPUT { wVk: VIRTUAL_KEY(0xE8), dwFlags: flags, ..KEYBDINPUT::default() };
        send(INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki } });
    }
}

/// The pointer stays where it is.
fn move_nowhere() {
    let mi = MOUSEINPUT { dwFlags: MOUSEEVENTF_MOVE, ..MOUSEINPUT::default() };
    send(INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi } });
}

#[test]
#[ignore = "sends input to the person's own session (a key that does nothing, a move of zero)"]
fn a_key_and_the_mouse_are_noticed_until_stop() {
    let _alone = alone();
    run(async {
        let hook = RawInputHook::new();
        let seen: Rc<RefCell<Vec<(InputKind, Ms)>>> = Rc::default();
        let into = seen.clone();
        let start = SystemClock.now();
        hook.start(Rc::new(move |kind, at| into.borrow_mut().push((kind, at)))).unwrap();
        for _ in 0..20 {
            unassigned_key();
            move_nowhere();
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let end = SystemClock.now();
        {
            let seen = seen.borrow();
            for kind in [InputKind::Keyboard, InputKind::Mouse] {
                let at: Vec<Ms> = seen.iter().filter(|(k, _)| *k == kind).map(|(_, at)| *at).collect();
                assert!(!at.is_empty(), "no {kind:?}");
                assert!(at.iter().all(|at| (start..=end).contains(at)));
                // One per second at most, though 20 were sent.
                assert!(at.windows(2).all(|two| two[0] / 1000 < two[1] / 1000));
            }
        }

        // Sent, not yet delivered, then stopped.
        tokio::time::sleep(Duration::from_millis(1_000)).await;
        seen.borrow_mut().clear();
        unassigned_key();
        move_nowhere();
        std::thread::sleep(Duration::from_millis(200));
        hook.stop();
        unassigned_key();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(seen.borrow().is_empty());
    });
}
