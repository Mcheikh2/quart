//! Small facts about this computer.

use quart_core::ports::PortError;

/// The computer's name, as other computers see it.
pub fn computer_name() -> String {
    todo!()
}

/// The language Windows is shown in for this person (`fr-FR`).
pub fn display_language() -> String {
    todo!()
}

/// Whether the taskbar is dark; `None` when it can't be read (keep what you had).
pub fn taskbar_is_dark() -> Option<bool> {
    todo!()
}

/// Opens a web page in the person's browser. Refuses anything but http and https: Windows would
/// run a file or another program for some other address.
pub fn open_url(url: &str) -> Result<(), PortError> {
    let _ = url;
    todo!()
}
