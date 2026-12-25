//! Small facts about this computer.

use quart_core::ports::PortError;
use url::Url;
use windows::Win32::Globalization::{GetUserPreferredUILanguages, MUI_LANGUAGE_NAME};
use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoUninitialize};
use windows::Win32::System::Registry::{HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RegGetValueW};
use windows::Win32::System::SystemInformation::{ComputerNameDnsHostname, GetComputerNameExW};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    GUI_INMENUMODE, GUI_POPUPMENUMODE, GUITHREADINFO, GetGUIThreadInfo, SW_SHOWNORMAL,
};
use windows::core::{HSTRING, PCWSTR, PWSTR, w};

/// The computer's name, as other computers see it.
pub fn computer_name() -> String {
    let mut length = 0;
    // SAFETY: without a buffer it only writes the length needed; the error it gives says just that.
    let _ = unsafe { GetComputerNameExW(ComputerNameDnsHostname, None, &mut length) };
    let mut name = vec![0; length as usize + 1];
    length = name.len() as u32;
    // SAFETY: `name` has room for `length` units.
    let read = unsafe { GetComputerNameExW(ComputerNameDnsHostname, Some(PWSTR(name.as_mut_ptr())), &mut length) };
    // The server wants a name, even on a computer that has none.
    read.ok().and_then(|()| first(&name)).unwrap_or_else(|| "Windows".to_owned())
}

/// The language Windows is shown in for this person (`fr-FR`).
pub fn display_language() -> String {
    let (mut count, mut length) = (0, 0);
    // SAFETY: without a buffer it only writes the count and the length needed.
    if unsafe { GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, None, &mut length) }.is_err() {
        return String::new();
    }
    let mut names = vec![0; length as usize];
    let buffer = Some(PWSTR(names.as_mut_ptr()));
    // SAFETY: `names` has room for `length` units.
    let read = unsafe { GetUserPreferredUILanguages(MUI_LANGUAGE_NAME, &mut count, buffer, &mut length) };
    // A list, the preferred one first.
    read.ok().and_then(|()| first(&names)).unwrap_or_default()
}

/// The text up to its terminator, unless it is empty.
fn first(text: &[u16]) -> Option<String> {
    let text = text.split(|unit| *unit == 0).next().filter(|text| !text.is_empty())?;
    Some(String::from_utf16_lossy(text))
}

/* ---------- the taskbar ---------- */

const THEME_KEY: PCWSTR = w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");

/// Whether the taskbar is dark; `None` when it can't be read (keep what you had).
///
/// Read again at each `settings_changed` of the hidden window: Windows tells of a change there.
pub fn taskbar_is_dark() -> Option<bool> {
    let mut value = 0_u32;
    let mut size = size_of::<u32>() as u32;
    let into = Some((&raw mut value).cast());
    // SAFETY: `value` is a DWORD, the only type asked for, and `size` is its size.
    let read = unsafe {
        RegGetValueW(HKEY_CURRENT_USER, THEME_KEY, w!("SystemUsesLightTheme"), RRF_RT_REG_DWORD, None, into, Some(&mut size))
    };
    read.is_ok().then_some(value).and_then(dark_from)
}

/// `SystemUsesLightTheme`: 0 is a dark taskbar, 1 a light one.
fn dark_from(value: u32) -> Option<bool> {
    match value {
        0 => Some(true),
        1 => Some(false),
        _ => None,
    }
}

/// Whether a menu of this thread is open. The thread goes on with its other work meanwhile, and a
/// menu that is replaced then disappears under the pointer, with the click on it.
pub fn menu_is_open() -> bool {
    let mut info = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..GUITHREADINFO::default() };
    // SAFETY: `info` is writable and says its size.
    let read = unsafe { GetGUIThreadInfo(GetCurrentThreadId(), &mut info) };
    read.is_ok() && (info.flags.contains(GUI_INMENUMODE) || info.flags.contains(GUI_POPUPMENUMODE))
}

/* ---------- the browser ---------- */

/// Opens a web page in the person's browser. Refuses anything but http and https: Windows would
/// run a file or another program for some other address.
pub fn open_url(url: &str) -> Result<(), PortError> {
    let page = HSTRING::from(web_page(url)?.as_str());
    let _com = Com::start();
    // SAFETY: the texts are live and terminated; no window, no parameters, no folder.
    let opened = unsafe { ShellExecuteW(None, w!("open"), &page, PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
    // Not a handle but a code: above 32 is success. The address stays out of the message.
    match opened.0 as isize {
        33.. => Ok(()),
        code => Err(format!("Windows could not open the page (code {code})").into()),
    }
}

fn web_page(url: &str) -> Result<Url, PortError> {
    match Url::parse(url) {
        Ok(url) if matches!(url.scheme(), "http" | "https") => Ok(url),
        _ => Err("not the address of a web page".into()),
    }
}

/// Some browsers are opened through COM, which wants to be started on the thread that asks.
struct Com(bool);

impl Com {
    fn start() -> Self {
        // SAFETY: undone in `drop`, on this same thread, only if it worked. A thread that already
        // uses COM another way refuses, and works as it is.
        Self(unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }.is_ok())
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: pairs with the CoInitializeEx that worked on this thread.
            unsafe { CoUninitialize() };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_taskbar_is_dark_at_0_light_at_1_and_unknown_otherwise() {
        assert_eq!(dark_from(0), Some(true));
        assert_eq!(dark_from(1), Some(false));
        assert_eq!(dark_from(2), None);
    }

    #[test]
    fn the_taskbar_value_is_the_one_windows_keeps() {
        // SAFETY: a constant, terminated text.
        let key = unsafe { THEME_KEY.to_string() }.unwrap();
        let parts: Vec<_> = key.split('\\').collect();
        assert_eq!(parts, ["Software", "Microsoft", "Windows", "CurrentVersion", "Themes", "Personalize"]);
        // Whatever it says here, reading it twice says the same.
        assert_eq!(taskbar_is_dark(), taskbar_is_dark());
    }

    #[test]
    fn the_computer_has_a_name_and_a_language() {
        let name = computer_name();
        assert!(!name.is_empty() && !name.contains('\0'));
        // The short name is the same one, cut at 15 characters and in capitals.
        let short = std::env::var("COMPUTERNAME").unwrap();
        assert!(name.to_uppercase().starts_with(&short.to_uppercase()));
        let language = display_language();
        assert!(language.len() >= 2 && !language.contains('\0'), "{language:?}");
    }

    /// On a desktop of its own: nothing shows on the screen.
    #[test]
    fn a_menu_is_open_only_while_it_is_shown() {
        use std::cell::Cell;
        use windows::Win32::System::StationsAndDesktops::{CreateDesktopW, DESKTOP_CONTROL_FLAGS, SetThreadDesktop};
        use windows::Win32::UI::WindowsAndMessaging::{
            AppendMenuW, CreatePopupMenu, CreateWindowExW, EndMenu, MF_STRING, SetTimer, TPM_LEFTALIGN, TrackPopupMenu,
            WINDOW_EX_STYLE, WINDOW_STYLE,
        };

        thread_local!(static WHILE_SHOWN: Cell<Option<bool>> = const { Cell::new(None) });
        extern "system" fn tick(_: windows::Win32::Foundation::HWND, _: u32, _: usize, _: u32) {
            WHILE_SHOWN.set(Some(menu_is_open()));
            // SAFETY: ends this thread's menu, if there is one.
            let _ = unsafe { EndMenu() };
        }
        let seen = std::thread::spawn(|| {
            const ALL: u32 = 0x1000_0000;
            // SAFETY: this thread has no window yet; everything made here is its own and goes with it.
            unsafe {
                let desktop = CreateDesktopW(w!("quart-test-menu"), None, None, DESKTOP_CONTROL_FLAGS(0), ALL, None).unwrap();
                SetThreadDesktop(desktop).unwrap();
                let (style, extended) = (WINDOW_STYLE::default(), WINDOW_EX_STYLE::default());
                let owner = CreateWindowExW(extended, w!("STATIC"), None, style, 0, 0, 0, 0, None, None, None, None).unwrap();
                let menu = CreatePopupMenu().unwrap();
                AppendMenuW(menu, MF_STRING, 1, w!("Stop")).unwrap();
                let before = menu_is_open();
                SetTimer(None, 0, 200, Some(tick));
                let _ = TrackPopupMenu(menu, TPM_LEFTALIGN, 10, 10, None, owner, None);
                (before, WHILE_SHOWN.get(), menu_is_open())
            }
        });
        assert_eq!(seen.join().unwrap(), (false, Some(true), false));
    }

    #[test]
    fn a_web_page_is_http_or_https() {
        assert_eq!(web_page("https://quart.example/connect?port=1&state=a b\"").unwrap().scheme(), "https");
        assert_eq!(web_page("HTTP://127.0.0.1:3000/connect").unwrap().scheme(), "http");
    }

    #[test]
    fn nothing_else_is_opened_and_the_refusal_does_not_repeat_it() {
        for address in [
            "",
            "https://",
            "/connect",
            "quart.example",
            r"C:\Windows\System32\calc.exe",
            r"\\server\share\x.exe",
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "ms-settings:privacy",
            "mailto:a@example.com",
            "calc.exe https://quart.example",
        ] {
            let refused = open_url(address).unwrap_err().to_string();
            assert_eq!(refused, "not the address of a web page", "{address}");
        }
    }
}
