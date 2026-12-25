//! The random values of one sign-in: 32 bytes each, written in base64url (43 characters).

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use quart_core::ports::PortError;
use sha2::{Digest, Sha256};

const LENGTH: usize = 43;

pub fn random() -> Result<String, PortError> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random numbers: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// What the server may know of the verifier before the exchange (RFC 7636, `S256`).
pub fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier))
}

/// Written as one of these values is: anything else is not the server's code.
pub fn is_well_formed(text: &str) -> bool {
    text.len() == LENGTH && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Whether two secrets are the same, in a time that doesn't tell how much of them is.
pub fn same(a: &str, b: &str) -> bool {
    let difference = a.bytes().zip(b.bytes()).fold(0, |seen, (x, y)| std::hint::black_box(seen | (x ^ y)));
    a.len() == b.len() && difference == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_challenge_is_the_one_of_rfc_7636() {
        // Appendix B.
        assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }

    #[test]
    fn a_secret_is_43_characters_of_base64url() {
        let (a, b) = (random().unwrap(), random().unwrap());
        assert!(is_well_formed(&a) && is_well_formed(&b) && is_well_formed(&challenge(&a)));
        assert_ne!(a, b);
        let long = "x".repeat(44);
        for text in ["", &a[1..], &long, &format!("{}=", &a[1..]), &format!("{}+", &a[1..]), &format!("{}é", &a[2..])] {
            assert!(!is_well_formed(text), "{text}");
        }
    }

    #[test]
    fn only_the_whole_secret_is_the_same() {
        assert!(same("abc", "abc"));
        for other in ["", "ab", "abcd", "abd", "bbc", "ABC"] {
            assert!(!same("abc", other) && !same(other, "abc"), "{other}");
        }
    }
}
