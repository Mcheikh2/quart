//! The real disk, which a test can make fail or wait.

use std::cell::{Cell, RefCell};
use std::io;
use std::path::Path;
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::fs::{FileSystem, RealFs};
use quart_core::testing::FsAnswer;

/// Asked before each write, with its path and its text.
type BeforeWrite = Rc<dyn Fn(&str, &str) -> FsAnswer>;

#[derive(Default)]
pub struct Disk {
    /// Writes of the outbox fail (a full disk, a locked file).
    pub fail_outbox_writes: Cell<bool>,
    /// Deletes of screenshot files still to refuse (an antivirus scanning a file it just saw).
    pub busy_shot_deletes: Cell<u32>,
    /// A file name whose delete Windows keeps refusing.
    pub locked_file: Cell<Option<&'static str>>,
    before_write: RefCell<Option<BeforeWrite>>,
}

impl Disk {
    pub fn before_write(&self, ask: impl Fn(&str, &str) -> FsAnswer + 'static) {
        self.before_write.replace(Some(Rc::new(ask)));
    }

    pub fn write_freely(&self) {
        self.before_write.replace(None);
    }
}

pub fn disk_full() -> io::Error {
    io::Error::other("disk full")
}

/// Another program holds the file: `ERROR_SHARING_VIOLATION` on Windows, `EBUSY` elsewhere.
fn busy() -> io::Error {
    io::Error::from_raw_os_error(if cfg!(windows) { 32 } else { 16 })
}

#[async_trait(?Send)]
impl FileSystem for Disk {
    async fn create_dir_all(&self, dir: &Path) -> io::Result<()> {
        RealFs.create_dir_all(dir).await
    }

    async fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        RealFs.read(path).await
    }

    async fn write(&self, path: &Path, bytes: &[u8], flush: bool) -> io::Result<()> {
        let name = path.to_string_lossy();
        if self.fail_outbox_writes.get() && name.contains("outbox.json") {
            return Err(disk_full());
        }
        let ask = self.before_write.borrow().clone();
        match ask.map_or(FsAnswer::Go, |ask| ask(&name, &String::from_utf8_lossy(bytes))) {
            FsAnswer::Go => {}
            FsAnswer::Fail(e) => return Err(e),
            FsAnswer::Wait(until) => until.await,
        }
        RealFs.write(path, bytes, flush).await
    }

    async fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        RealFs.rename(from, to).await
    }

    async fn remove(&self, path: &Path) -> io::Result<()> {
        if self.locked_file.get().is_some_and(|name| path.file_name().is_some_and(|n| n == name)) {
            return Err(busy());
        }
        let left = self.busy_shot_deletes.get();
        if left > 0 && path.to_string_lossy().contains("pending-shots") {
            self.busy_shot_deletes.set(left - 1);
            return Err(busy());
        }
        RealFs.remove(path).await
    }

    async fn list(&self, dir: &Path) -> io::Result<Vec<String>> {
        RealFs.list(dir).await
    }
}
