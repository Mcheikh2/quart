//! Keeps the device key encrypted on the disk.

use std::cell::RefCell;
use std::io;
use std::path::PathBuf;
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::fs::{FileSystem, remove_with_retry, write_atomic};
use quart_core::ports::{SecretCipher, TokenHolder};

/// Without the cipher the key lives in memory for the session only (`persistent` is false) and
/// nothing is written.
pub struct TokenStore {
    file: PathBuf,
    cipher: Rc<dyn SecretCipher>,
    fs: Rc<dyn FileSystem>,
    memory: RefCell<Option<String>>,
}

impl TokenStore {
    pub fn new(file: impl Into<PathBuf>, cipher: Rc<dyn SecretCipher>, fs: Rc<dyn FileSystem>) -> Self {
        Self { file: file.into(), cipher, fs, memory: RefCell::default() }
    }

    /// The key held in memory (after `load` or `save`), for the API client.
    pub fn current(&self) -> Option<String> {
        self.memory.borrow().clone()
    }

    fn open_sealed(&self, sealed: &[u8]) -> Option<String> {
        String::from_utf8(self.cipher.decrypt(sealed).ok()?).ok()
    }
}

#[async_trait(?Send)]
impl TokenHolder for TokenStore {
    /// A file that can't be read is no key; one that can't be decrypted is deleted too.
    async fn load(&self) -> io::Result<Option<String>> {
        if let Some(token) = self.current() {
            return Ok(Some(token));
        }
        if !self.cipher.available() {
            return Ok(None);
        }
        let Ok(sealed) = self.fs.read(&self.file).await else {
            return Ok(None);
        };
        let token = self.open_sealed(&sealed);
        match &token {
            Some(token) => drop(self.memory.replace(Some(token.clone()))),
            None => drop(self.fs.remove(&self.file).await),
        }
        Ok(token)
    }

    /// The key is held only once it is on the disk, or once no earlier one is there any more: it
    /// would be the next launch's.
    async fn save(&self, token: &str) -> io::Result<()> {
        if self.cipher.available() {
            let sealed = self.cipher.encrypt(token.as_bytes()).map_err(io::Error::other)?;
            write_atomic(&*self.fs, &self.file, &sealed).await?;
        } else {
            remove_with_retry(&*self.fs, &self.file).await?;
        }
        self.memory.replace(Some(token.to_owned()));
        Ok(())
    }

    async fn clear(&self) -> io::Result<()> {
        self.memory.replace(None);
        remove_with_retry(&*self.fs, &self.file).await
    }

    fn persistent(&self) -> bool {
        self.cipher.available()
    }
}
