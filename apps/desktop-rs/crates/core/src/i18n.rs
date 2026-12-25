//! The app's texts, in French and English.
//!
//! They are written in `packages/shared/src/i18n` (the web app uses the same dictionaries).
//! `scripts/export-i18n.ts` copies the ones the desktop needs to `i18n/fr.json` and `i18n/en.json`,
//! which are built into the app; a test fails when the copies are out of date.

use std::collections::HashMap;
use std::fmt::Display;
use std::sync::LazyLock;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(from = "String", into = "&'static str")]
pub enum Locale {
    Fr,
    En,
}

impl Locale {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fr => "fr",
            Self::En => "en",
        }
    }

    /// Exactly `fr` or `en`.
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "fr" => Some(Self::Fr),
            "en" => Some(Self::En),
            _ => None,
        }
    }

    /// The app's language for a system or browser language: French for any French, else English.
    pub fn pick(language: &str) -> Self {
        let first = language.split(',').next().unwrap_or("").trim().to_lowercase();
        if first.starts_with("fr") { Self::Fr } else { Self::En }
    }
}

impl From<String> for Locale {
    /// A language this build doesn't have (a newer server's) reads as English.
    fn from(text: String) -> Self {
        Self::parse(&text).unwrap_or(Self::En)
    }
}

impl From<Locale> for &'static str {
    fn from(locale: Locale) -> Self {
        locale.as_str()
    }
}

type Dictionary = HashMap<String, String>;

static FR: LazyLock<Dictionary> = LazyLock::new(|| read(include_str!("../i18n/fr.json")));
static EN: LazyLock<Dictionary> = LazyLock::new(|| read(include_str!("../i18n/en.json")));

fn read(json: &str) -> Dictionary {
    serde_json::from_str(json).expect("the built-in texts are valid JSON")
}

/// The text named `key` (`desktop.tray.open`), with each `{name}` replaced by its value. An unknown
/// name stays as written; an unknown key gives the key itself (and fails a debug build).
pub fn t(locale: Locale, key: &str, vars: &[(&str, &dyn Display)]) -> String {
    let dictionary = match locale {
        Locale::Fr => &FR,
        Locale::En => &EN,
    };
    let Some(template) = dictionary.get(key) else {
        debug_assert!(false, "no text named {key}: add it to @quart/shared and run the export");
        return key.to_owned();
    };
    if vars.is_empty() {
        return template.clone();
    }
    let mut out = String::with_capacity(template.len());
    let mut rest = template.as_str();
    while let Some(open) = rest.find('{') {
        let (before, from) = rest.split_at(open);
        out.push_str(before);
        let end = from.find('}');
        let value = end.and_then(|end| vars.iter().find(|(name, _)| *name == &from[1..end]));
        match (end, value) {
            (Some(end), Some((_, value))) => {
                out.push_str(&value.to_string());
                rest = &from[end + 1..];
            }
            _ => {
                out.push('{');
                rest = &from[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn both_languages_have_the_same_texts() {
        let keys = |d: &Dictionary| {
            let mut keys: Vec<_> = d.keys().cloned().collect();
            keys.sort();
            keys
        };
        assert_eq!(keys(&FR), keys(&EN));
        assert!(FR.values().chain(EN.values()).all(|text| !text.trim().is_empty()));
    }

    #[test]
    fn values_fill_their_names_once() {
        let project = "R&D {project}";
        assert_eq!(t(Locale::En, "desktop.tray.start", &[("project", &project)]), "Start: R&D {project}");
        assert_eq!(t(Locale::En, "desktop.notice.dropped.title.many", &[("count", &3)]), "3 changes refused");
        assert_eq!(t(Locale::En, "desktop.notice.dropped.title.many", &[("other", &3)]), "{count} changes refused");
        assert_eq!(t(Locale::Fr, "desktop.tray.quit", &[]), "Quitter Quart");
    }

    #[test]
    fn any_french_is_french() {
        assert_eq!(Locale::pick("fr-CA,fr;q=0.9"), Locale::Fr);
        assert_eq!(Locale::pick("FR"), Locale::Fr);
        assert_eq!(Locale::pick("de-DE"), Locale::En);
        assert_eq!(Locale::pick(""), Locale::En);
    }
}
