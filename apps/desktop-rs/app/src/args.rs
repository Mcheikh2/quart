//! The exact arguments of each bridge command (`apps/desktop/src/main/ipc.ts`). The window sends
//! them as one list, read as a tuple: a missing, extra, unknown or malformed argument fails and
//! the command never runs. Ids are the API's ids; texts are bounded.

use quart_core::i18n::Locale;
use quart_core::ids::is_id;
use serde::Deserialize;

/// The list of a command that takes nothing.
pub type NoArgs = [(); 0];

/// An id of the API.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub struct Id(pub String);

impl TryFrom<String> for Id {
    type Error = &'static str;
    fn try_from(text: String) -> Result<Self, Self::Error> {
        if is_id(&text) { Ok(Self(text)) } else { Err("not an id") }
    }
}

/// The length JavaScript gives a text, which is what the original limits count.
fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The id of a notice.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub struct NoticeId(pub String);

impl TryFrom<String> for NoticeId {
    type Error = &'static str;
    fn try_from(text: String) -> Result<Self, Self::Error> {
        if (1..=64).contains(&js_len(&text)) { Ok(Self(text)) } else { Err("not a notice's id") }
    }
}

/// A server address as typed. Only bounded here: the tracker checks it and answers why it refuses one.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub struct ServerAddress(pub String);

impl TryFrom<String> for ServerAddress {
    type Error = &'static str;
    fn try_from(text: String) -> Result<Self, Self::Error> {
        if js_len(&text) <= 2048 { Ok(Self(text)) } else { Err("the address is too long") }
    }
}

/// `fr` or `en`, nothing else ([`Locale`] itself reads an unknown language as English).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(try_from = "String")]
pub struct Language(pub Locale);

impl TryFrom<String> for Language {
    type Error = &'static str;
    fn try_from(text: String) -> Result<Self, Self::Error> {
        Locale::parse(&text).map(Self).ok_or("not a language Quart speaks")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowAction {
    Minimize,
    Close,
}
