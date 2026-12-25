//! The timer's state on the disk (`timer.json`).

use std::io;
use std::path::PathBuf;
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::fs::FileSystem;
use quart_core::timer_state::TimerState;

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
        let _ = (&self.file, &self.fs);
        todo!()
    }
    async fn save(&self, state: &TimerState) -> io::Result<()> {
        let _ = state;
        todo!()
    }
}
