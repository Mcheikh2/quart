//! Encryption for this Windows user on this computer (DPAPI).

use quart_core::ports::{PortError, SecretCipher};

#[derive(Debug, Clone, Copy, Default)]
pub struct Dpapi;

impl SecretCipher for Dpapi {
    fn available(&self) -> bool {
        todo!()
    }
    fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, PortError> {
        let _ = plain;
        todo!()
    }
    fn decrypt(&self, sealed: &[u8]) -> Result<Vec<u8>, PortError> {
        let _ = sealed;
        todo!()
    }
}
