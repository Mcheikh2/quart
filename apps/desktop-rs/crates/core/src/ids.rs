//! Ids are the API's: 8-4-4-4-12 hexadecimal, in any case. Two ids that differ only by case are
//! the same id (the server answers in lower case, whatever was sent).

use uuid::Uuid;

/// A new random id.
pub fn new_id() -> String {
    Uuid::new_v4().to_string()
}

/// The same id, whatever the case.
pub fn same_id(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

/// The id as a key: lower case.
pub fn id_key(id: &str) -> String {
    id.to_ascii_lowercase()
}

/// Any 8-4-4-4-12 hexadecimal id, as Postgres accepts it (`idSchema` in `@quart/shared`).
pub fn is_id(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_id_is_eight_four_four_four_twelve_hexadecimal() {
        assert!(is_id("44444444-4444-4444-8444-444444444444"));
        assert!(is_id("ABCDEF01-0000-0000-0000-abcdef012345"));
        assert!(is_id(&new_id()));
        for text in [
            "",
            "x",
            "44444444444444448444444444444444",
            "44444444-4444-4444-8444-44444444444g",
            "é4444444-4444-4444-8444-4444444444",
        ] {
            assert!(!is_id(text), "{text}");
        }
    }

    #[test]
    fn case_never_matters() {
        assert!(same_id("ABCDEF01-0000-0000-0000-abcdef012345", "abcdef01-0000-0000-0000-ABCDEF012345"));
        assert!(!same_id("a", "b"));
        assert_eq!(id_key("AB-1"), "ab-1");
    }
}
