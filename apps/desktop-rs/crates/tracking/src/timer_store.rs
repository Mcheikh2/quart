//! The timer's state on the disk (`timer.json`).

use std::io;
use std::path::PathBuf;
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::fs::{FileSystem, write_atomic};
use quart_core::timer_state::TimerState;
use serde_json::Value;

#[async_trait(?Send)]
pub trait TimerStore {
    async fn load(&self) -> io::Result<TimerState>;
    async fn save(&self, state: &TimerState) -> io::Result<()>;
}

/// A JSON file, replaced in one step. A missing or malformed file is "stopped"; any other read
/// error is returned, so a locked file is never mistaken for "stopped".
pub struct FileTimerStore {
    file: PathBuf,
    fs: Rc<dyn FileSystem>,
}

impl FileTimerStore {
    pub fn new(file: impl Into<PathBuf>, fs: Rc<dyn FileSystem>) -> Self {
        Self { file: file.into(), fs }
    }
}

#[async_trait(?Send)]
impl TimerStore for FileTimerStore {
    async fn load(&self) -> io::Result<TimerState> {
        match self.fs.read(&self.file).await {
            Ok(bytes) => Ok(parse(&bytes).unwrap_or_default()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(TimerState::default()),
            Err(e) => Err(e),
        }
    }

    async fn save(&self, state: &TimerState) -> io::Result<()> {
        write_atomic(&*self.fs, &self.file, &serde_json::to_vec(state)?).await
    }
}

fn parse(bytes: &[u8]) -> Option<TimerState> {
    let mut saved: Value = serde_json::from_slice(bytes).ok()?;
    // Saved by an older app, where `true` always meant this timer was stopped by another device.
    if let Some(other) = saved.get_mut("otherDevice").filter(|v| **v == true) {
        *other = "stopped_here".into();
    }
    serde_json::from_value(saved).ok()
}
