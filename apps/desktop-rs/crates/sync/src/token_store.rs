//! Keeps the device key encrypted on the disk.

use std::io;
use std::path::PathBuf;
use std::rc::Rc;

use async_trait::async_trait;
use quart_core::fs::FileSystem;
use quart_core::ports::{SecretCipher, TokenHolder};

/// Without the cipher the key lives in memory for the session only (`persistent` is false) and
/// nothing is written.
pub struct TokenStore {
    file: PathBuf,
    cipher: Rc<dyn SecretCipher>,
    fs: Rc<dyn FileSystem>,
}

impl TokenStore {
    pub fn new(file: impl Into<PathBuf>, cipher: Rc<dyn SecretCipher>, fs: Rc<dyn FileSystem>) -> Self {
        Self { file: file.into(), cipher, fs }
    }

    /// The key held in memory (after `load` or `save`), for the API client.
    pub fn current(&self) -> Option<String> {
        let _ = (&self.file, &self.fs);
        todo!()
    }
}

#[async_trait(?Send)]
impl TokenHolder for TokenStore {
    async fn load(&self) -> io::Result<Option<String>> {
        todo!()
    }
    async fn save(&self, token: &str) -> io::Result<()> {
        let _ = token;
        todo!()
    }
    async fn clear(&self) -> io::Result<()> {
        todo!()
    }
    fn persistent(&self) -> bool {
        self.cipher.available()
    }
}
