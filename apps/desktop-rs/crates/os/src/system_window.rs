//! What Windows tells every top-level window: sleep, lock, setting changes, the end of the
//! session. A hidden window on a thread of its own hears it, so nothing waits on the interface.

use std::rc::Rc;

use quart_core::ports::{PortError, PowerEvent, PowerMonitor};
use quart_core::schedule::Guard;

/// Called on the hidden window's thread.
pub struct SystemHandlers {
    pub power: Box<dyn Fn(PowerEvent) + Send>,
    /// A setting changed: the taskbar's theme may have.
    pub settings_changed: Box<dyn Fn() + Send>,
    /// Windows is ending the session (shutdown, restart, log-off). Called once; Windows goes on
    /// once it returns, so what must be written is written before.
    pub session_end: Box<dyn Fn() + Send>,
}

/// The hidden window. Dropping it closes the window and ends its thread.
pub struct SystemWindow {}

impl SystemWindow {
    pub fn open(handlers: SystemHandlers) -> Result<Self, PortError> {
        let _ = handlers;
        todo!()
    }
}

/// The engine's side of the power events; stays on the engine's thread (it needs its `LocalSet`).
pub struct PowerEvents {}

/// The handler to give the hidden window, and the monitor to give the tracker.
pub fn power_events() -> (Box<dyn Fn(PowerEvent) + Send>, PowerEvents) {
    todo!()
}

impl PowerMonitor for PowerEvents {
    fn listen(&self, listener: Rc<dyn Fn(PowerEvent)>) -> Guard {
        let _ = listener;
        todo!()
    }
}
