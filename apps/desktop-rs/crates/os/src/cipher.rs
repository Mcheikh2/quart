//! Encryption for this Windows user on this computer (DPAPI).

use quart_core::ports::{PortError, SecretCipher};
use windows::Win32::Foundation::{HLOCAL, LocalFree};
use windows::Win32::Security::Cryptography::{
    CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
};
use windows::core::PCWSTR;

#[derive(Debug, Clone, Copy, Default)]
pub struct Dpapi;

impl SecretCipher for Dpapi {
    fn available(&self) -> bool {
        const PROBE: &[u8] = b"quart";
        self.encrypt(PROBE).and_then(|sealed| self.decrypt(&sealed)).is_ok_and(|plain| plain == PROBE)
    }

    fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, PortError> {
        let input = blob(plain)?;
        let mut output = Output::default();
        // SAFETY: `input` points at `plain`, only read; Windows fills `output`, which frees it.
        unsafe { CryptProtectData(&input, PCWSTR::null(), None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output.0) }?;
        Ok(output.bytes())
    }

    fn decrypt(&self, sealed: &[u8]) -> Result<Vec<u8>, PortError> {
        let input = blob(sealed)?;
        let mut output = Output::default();
        // SAFETY: `input` points at `sealed`, only read; Windows fills `output`, which frees it.
        unsafe { CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut output.0) }?;
        Ok(output.bytes())
    }
}

/// What Windows reads. It never writes there, though the type can't say so.
fn blob(bytes: &[u8]) -> Result<CRYPT_INTEGER_BLOB, PortError> {
    Ok(CRYPT_INTEGER_BLOB { cbData: u32::try_from(bytes.len())?, pbData: bytes.as_ptr().cast_mut() })
}

/// What Windows gives back: memory it allocated and leaves to us.
#[derive(Default)]
struct Output(CRYPT_INTEGER_BLOB);

impl Output {
    fn bytes(&self) -> Vec<u8> {
        if self.0.pbData.is_null() {
            return Vec::new();
        }
        // SAFETY: Windows filled the pointer and the length together.
        unsafe { std::slice::from_raw_parts(self.0.pbData, self.0.cbData as usize) }.to_vec()
    }
}

impl Drop for Output {
    fn drop(&mut self) {
        // SAFETY: allocated by Windows with LocalAlloc, freed once; null is allowed.
        unsafe { LocalFree(Some(HLOCAL(self.0.pbData.cast()))) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_encrypted_reads_back() {
        assert!(Dpapi.available());
        for secret in [&b"qk_test-device-key"[..], b"", &[0, 255, 0]] {
            let sealed = Dpapi.encrypt(secret).unwrap();
            assert!(secret.is_empty() || !sealed.windows(secret.len()).any(|part| part == secret));
            assert_eq!(Dpapi.decrypt(&sealed).unwrap(), secret);
        }
    }

    #[test]
    fn what_was_not_encrypted_here_is_an_error() {
        assert!(Dpapi.decrypt(b"not encrypted").is_err());
        assert!(Dpapi.decrypt(b"").is_err());
        let mut sealed = Dpapi.encrypt(b"qk_test-device-key").unwrap();
        *sealed.last_mut().unwrap() ^= 1;
        assert!(Dpapi.decrypt(&sealed).is_err());
    }
}
