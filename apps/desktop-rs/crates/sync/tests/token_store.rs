//! The stored device key (`apps/desktop/test/token-store.test.ts`).

use std::cell::Cell;
use std::io;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use quart_core::fs::{FileSystem, RealFs};
use quart_core::ports::{PortError, SecretCipher, TokenHolder};
use quart_core::testing::{FsAnswer, FsCall, MemFs, run};
use quart_sync::TokenStore;

struct Reversed {
    available: bool,
    decrypts: bool,
}

const CIPHER: Reversed = Reversed { available: true, decrypts: true };
const NO_CIPHER: Reversed = Reversed { available: false, decrypts: true };
const BAD_CIPHER: Reversed = Reversed { available: true, decrypts: false };

impl SecretCipher for Reversed {
    fn available(&self) -> bool {
        self.available
    }
    fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, PortError> {
        Ok(plain.iter().rev().copied().collect())
    }
    fn decrypt(&self, sealed: &[u8]) -> Result<Vec<u8>, PortError> {
        if self.decrypts { self.encrypt(sealed) } else { Err("bad".into()) }
    }
}

fn store(file: &Path, cipher: Reversed) -> TokenStore {
    TokenStore::new(file, Rc::new(cipher), Rc::new(RealFs))
}

/// A folder, and where the key goes in it.
fn place() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("data").join("token.bin");
    (dir, file)
}

#[test]
fn it_reads_back_through_the_cipher_and_never_writes_the_key_as_it_is() {
    run(async {
        let (_dir, file) = place();
        let s = store(&file, CIPHER);
        assert!(s.persistent());
        s.save("secret-token-123").await.unwrap();
        let bytes = std::fs::read(&file).unwrap();
        assert!(!bytes.windows(16).any(|w| w == b"secret-token-123"));
        assert_eq!(store(&file, CIPHER).load().await.unwrap().as_deref(), Some("secret-token-123"));
    });
}

#[test]
fn without_encryption_the_key_is_not_written() {
    run(async {
        let (_dir, file) = place();
        let s = store(&file, NO_CIPHER);
        assert!(!s.persistent());
        s.save("secret-token-123").await.unwrap();
        assert!(!file.exists());
        assert_eq!(s.load().await.unwrap().as_deref(), Some("secret-token-123"));
        assert_eq!(store(&file, NO_CIPHER).load().await.unwrap(), None);
    });
}

#[test]
fn clear_deletes_the_file_and_the_copy_in_memory() {
    run(async {
        let (_dir, file) = place();
        let s = store(&file, CIPHER);
        s.save("abc").await.unwrap();
        s.clear().await.unwrap();
        assert!(!file.exists());
        assert_eq!(s.load().await.unwrap(), None);
        s.clear().await.unwrap();
    });
}

#[test]
fn clear_forgets_the_key_even_when_the_file_cannot_be_deleted() {
    run(async {
        let fs = MemFs::new();
        let s = TokenStore::new("token.bin", Rc::new(CIPHER), fs.clone());
        s.save("abc").await.unwrap();
        fs.intercept(|call| match call {
            FsCall::Remove(_) => FsAnswer::Fail(io::Error::other("locked")),
            _ => FsAnswer::Go,
        });
        assert_eq!(s.clear().await.unwrap_err().to_string(), "locked");
        assert_eq!(s.current(), None);
    });
}

/// An antivirus or a backup reads the file while the person signs out.
#[test]
fn a_key_held_for_a_moment_is_still_deleted() {
    run(async {
        let fs = MemFs::new();
        let s = TokenStore::new("token.bin", Rc::new(CIPHER), fs.clone());
        s.save("abc").await.unwrap();
        let refusals = Cell::new(2);
        fs.intercept(move |call| match call {
            FsCall::Remove(_) if refusals.get() > 0 => {
                refusals.set(refusals.get() - 1);
                FsAnswer::Fail(io::ErrorKind::ResourceBusy.into())
            }
            _ => FsAnswer::Go,
        });
        s.clear().await.unwrap();
        assert_eq!(fs.get("token.bin"), None);
    });
}

/// Windows' encryption is missing for one launch, in which another person signs in.
#[test]
fn a_key_kept_in_memory_only_leaves_no_earlier_one_on_the_disk() {
    run(async {
        let (_dir, file) = place();
        store(&file, CIPHER).save("saras-key").await.unwrap();
        let without = store(&file, NO_CIPHER);
        assert_eq!(without.load().await.unwrap(), None);
        without.save("noas-key").await.unwrap();
        assert_eq!(without.current().as_deref(), Some("noas-key"));
        assert_eq!(store(&file, CIPHER).load().await.unwrap(), None);
    });
}

#[test]
fn current_is_the_key_in_memory() {
    run(async {
        let (_dir, file) = place();
        let s = store(&file, CIPHER);
        assert_eq!(s.current(), None);
        s.save("abc").await.unwrap();
        assert_eq!(s.current().as_deref(), Some("abc"));
        let reopened = store(&file, CIPHER);
        assert_eq!(reopened.current(), None);
        reopened.load().await.unwrap();
        assert_eq!(reopened.current().as_deref(), Some("abc"));
        reopened.clear().await.unwrap();
        assert_eq!(reopened.current(), None);
    });
}

#[test]
fn a_file_that_cannot_be_decrypted_is_no_key_and_is_deleted() {
    run(async {
        let (_dir, file) = place();
        store(&file, CIPHER).save("abc").await.unwrap();
        assert_eq!(store(&file, BAD_CIPHER).load().await.unwrap(), None);
        assert!(!file.exists());

        // Decrypted, but not to a key.
        std::fs::write(&file, [0xff, 0xfe]).unwrap();
        assert_eq!(store(&file, CIPHER).load().await.unwrap(), None);
        assert!(!file.exists());
    });
}

#[test]
fn a_failed_save_leaves_no_temporary_file_and_holds_no_key() {
    run(async {
        for failing in ["write", "rename"] {
            let fs = MemFs::new();
            let disk = Rc::downgrade(&fs);
            fs.intercept(move |call| match (failing, call) {
                ("write", FsCall::Write { path, bytes, .. }) => {
                    // The bytes were written before the disk gave up.
                    disk.upgrade().unwrap().put(path, bytes);
                    FsAnswer::Fail(io::Error::other("disk full"))
                }
                ("rename", FsCall::Rename { .. }) => FsAnswer::Fail(io::Error::other("disk full")),
                _ => FsAnswer::Go,
            });
            let s = TokenStore::new("data/token.bin", Rc::new(CIPHER), fs.clone());
            assert_eq!(s.save("abc").await.unwrap_err().to_string(), "disk full", "{failing}");
            assert!(fs.list(Path::new("data")).await.is_err(), "nothing is left after a failed {failing}");
            assert_eq!(s.current(), None);
            assert_eq!(s.load().await.unwrap(), None);
        }
    });
}
