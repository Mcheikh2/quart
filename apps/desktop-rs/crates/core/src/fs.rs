//! The file operations the app uses, behind a trait so tests can make them fail or wait.

use std::io;
use std::path::Path;
use std::time::Duration;

use async_trait::async_trait;
use tokio::io::AsyncWriteExt;

#[async_trait(?Send)]
pub trait FileSystem {
    async fn create_dir_all(&self, dir: &Path) -> io::Result<()>;
    async fn read(&self, path: &Path) -> io::Result<Vec<u8>>;
    /// Creates or replaces the file. With `flush` the bytes have reached the disk (fsync) when this
    /// returns.
    async fn write(&self, path: &Path, bytes: &[u8], flush: bool) -> io::Result<()>;
    /// Replaces `to` when it exists.
    async fn rename(&self, from: &Path, to: &Path) -> io::Result<()>;
    /// A missing file is fine.
    async fn remove(&self, path: &Path) -> io::Result<()>;
    /// The names (not the paths) of what is in the folder.
    async fn list(&self, dir: &Path) -> io::Result<Vec<String>>;

    async fn read_to_string(&self, path: &Path) -> io::Result<String> {
        let bytes = self.read(path).await?;
        String::from_utf8(bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }
}

/// The computer's disk.
#[derive(Debug, Clone, Copy, Default)]
pub struct RealFs;

#[async_trait(?Send)]
impl FileSystem for RealFs {
    async fn create_dir_all(&self, dir: &Path) -> io::Result<()> {
        tokio::fs::create_dir_all(dir).await
    }

    /// Waits out a program that holds the file for a moment (an antivirus, when Quart starts).
    async fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        with_retry(async || tokio::fs::read(path).await).await
    }

    async fn write(&self, path: &Path, bytes: &[u8], flush: bool) -> io::Result<()> {
        let mut file = tokio::fs::File::create(path).await?;
        file.write_all(bytes).await?;
        // tokio writes in the background: without this an error of the last write would be lost.
        file.flush().await?;
        if flush {
            file.sync_all().await?;
        }
        Ok(())
    }

    async fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        tokio::fs::rename(from, to).await
    }

    async fn remove(&self, path: &Path) -> io::Result<()> {
        match tokio::fs::remove_file(path).await {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }

    async fn list(&self, dir: &Path) -> io::Result<Vec<String>> {
        let mut names = Vec::new();
        let mut entries = tokio::fs::read_dir(dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            names.push(entry.file_name().to_string_lossy().into_owned());
        }
        Ok(names)
    }
}

/// Windows refuses for a moment while an antivirus or an indexer holds the file.
fn is_transient(e: &io::Error) -> bool {
    const ACCESS_DENIED: i32 = 5;
    const SHARING_VIOLATION: i32 = 32;
    const LOCK_VIOLATION: i32 = 33;
    match e.raw_os_error() {
        Some(code) if cfg!(windows) => matches!(code, ACCESS_DENIED | SHARING_VIOLATION | LOCK_VIOLATION),
        _ => matches!(e.kind(), io::ErrorKind::PermissionDenied | io::ErrorKind::ResourceBusy),
    }
}

/// Five tries over about 0.25 s, only for a refusal that passes.
async fn with_retry<T>(op: impl AsyncFn() -> io::Result<T>) -> io::Result<T> {
    for attempt in 0..4u32 {
        match op().await {
            Err(e) if is_transient(&e) => {
                tokio::time::sleep(Duration::from_millis(15 << attempt)).await;
            }
            done => return done,
        }
    }
    op().await
}

pub async fn rename_with_retry(fs: &dyn FileSystem, from: &Path, to: &Path) -> io::Result<()> {
    with_retry(async || fs.rename(from, to).await).await
}

/// Deletes a file (a missing one is fine), retrying while Windows refuses for a moment: an
/// antivirus scans a screenshot it just saw written. A file that stays locked is an error.
pub async fn remove_with_retry(fs: &dyn FileSystem, path: &Path) -> io::Result<()> {
    with_retry(async || fs.remove(path).await).await
}

/// Replaces a file in one step: a temporary file in the same folder, flushed to the disk, then
/// renamed over it. A crash or a power cut leaves the previous file or the next one, never half.
pub async fn write_atomic(fs: &dyn FileSystem, file: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = tmp_path(file);
    let written = async {
        if let Some(dir) = file.parent() {
            fs.create_dir_all(dir).await?;
        }
        fs.write(&tmp, bytes, true).await?;
        rename_with_retry(fs, &tmp, file).await
    }
    .await;
    if written.is_err() {
        // Best effort: the next launch removes a leftover.
        let _ = fs.remove(&tmp).await;
    }
    written
}

/// `<file>.tmp`
pub fn tmp_path(file: &Path) -> std::path::PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(".tmp");
    name.into()
}

#[cfg(all(test, windows))]
mod tests {
    use std::os::windows::fs::OpenOptionsExt;

    use super::*;

    #[tokio::test]
    async fn a_file_held_for_a_moment_is_still_read() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("timer.json");
        std::fs::write(&file, "kept").unwrap();
        let held = std::fs::OpenOptions::new().read(true).share_mode(0).open(&file).unwrap();
        assert!(is_transient(&std::fs::read(&file).unwrap_err()));
        let release = async {
            tokio::time::sleep(Duration::from_millis(40)).await;
            drop(held);
        };
        let (read, ()) = tokio::join!(RealFs.read(&file), release);
        assert_eq!(read.unwrap(), b"kept");
    }

    #[test]
    fn a_missing_file_is_not_waited_for() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!is_transient(&std::fs::read(dir.path().join("none")).unwrap_err()));
    }
}
