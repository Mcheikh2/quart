//! Settings of debug builds, for tests that run the app itself. A release build has none of this:
//! it has one data folder, and opens the sign-in page in the browser and nowhere else.
//!
//! - `QUART_DATA_DIR` keeps everything the app writes in that folder, and lets this copy run next
//!   to another one;
//! - `QUART_SIGN_IN_URL_FILE` writes the sign-in page's address to that file instead of opening
//!   the browser.

use std::path::PathBuf;

#[cfg(debug_assertions)]
mod settings {
    use std::path::PathBuf;

    fn path(name: &str) -> Option<PathBuf> {
        let set = std::env::var_os(name).filter(|v| !v.is_empty())?;
        std::path::absolute(set).ok()
    }

    pub fn data_dir() -> Option<PathBuf> {
        path("QUART_DATA_DIR")
    }

    pub fn sign_in_url_file() -> Option<PathBuf> {
        path("QUART_SIGN_IN_URL_FILE")
    }
}

#[cfg(not(debug_assertions))]
mod settings {
    use std::path::PathBuf;

    pub fn data_dir() -> Option<PathBuf> {
        None
    }

    pub fn sign_in_url_file() -> Option<PathBuf> {
        None
    }
}

pub fn data_dir() -> Option<PathBuf> {
    settings::data_dir()
}

pub fn sign_in_url_file() -> Option<PathBuf> {
    settings::sign_in_url_file()
}

#[cfg(test)]
mod tests {
    /// The names are read in one place, which only a debug build compiles.
    #[test]
    fn a_release_build_does_not_know_these_settings() {
        let sources = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = 0;
        for file in std::fs::read_dir(sources).unwrap() {
            let path = file.unwrap().path();
            let text = std::fs::read_to_string(&path).unwrap();
            files += 1;
            // Comments may name them; code may not.
            let code: String = text.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
            let code = if path.ends_with("dev.rs") {
                let (gated, rest) = code.split_once("#[cfg(not(debug_assertions))]").expect("the release half");
                assert!(gated.contains("#[cfg(debug_assertions)]\nmod settings {"));
                assert_eq!(gated.matches("std::env::").count(), 1);
                let (release, _tests) = rest.split_once("#[cfg(test)]").expect("these tests");
                release.to_owned()
            } else {
                code
            };
            for name in ["DATA_DIR", "SIGN_IN_URL_FILE"].map(|n| format!("QUART_{n}")) {
                assert!(!code.contains(&name), "{name} in {}", path.display());
            }
        }
        assert!(files > 10);
    }

    /// `cargo test --release`: the settings are there and change nothing.
    #[cfg(not(debug_assertions))]
    #[test]
    fn a_release_build_ignores_them() {
        assert_eq!(super::data_dir(), None);
        assert_eq!(super::sign_in_url_file(), None);
    }
}
