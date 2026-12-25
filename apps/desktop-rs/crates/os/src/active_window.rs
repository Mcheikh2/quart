//! The app in front.

use std::collections::HashMap;
use std::ffi::c_void;
use std::sync::{LazyLock, Mutex, PoisonError};

use async_trait::async_trait;
use quart_core::ports::{AppSample, WindowSampler};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::System::Threading::{
    OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
};
use windows::core::{BOOL, HSTRING, PWSTR};

/// Reads it away from the engine's thread.
#[derive(Debug, Clone, Copy, Default)]
pub struct ActiveWindow;

#[async_trait(?Send)]
impl WindowSampler for ActiveWindow {
    async fn sample(&self, include_title: bool) -> Option<AppSample> {
        tokio::task::spawn_blocking(move || sample_now(include_title)).await.ok()?
    }
}

fn sample_now(include_title: bool) -> Option<AppSample> {
    // SAFETY: no arguments; a null window is handled below.
    let window = unsafe { GetForegroundWindow() };
    if window.is_invalid() {
        return None;
    }
    sample_of(app_name(&program_of(window)?), include_title, || title_of(window))
}

/// The title is read only when the company allows it.
fn sample_of(app: Option<String>, include_title: bool, title: impl FnOnce() -> String) -> Option<AppSample> {
    Some(AppSample { app: app?, title: include_title.then(title) })
}

fn title_of(window: HWND) -> String {
    // SAFETY: takes the window by value; one that is gone has no text.
    let length = unsafe { GetWindowTextLengthW(window) };
    let mut text = vec![0; usize::try_from(length).unwrap_or(0) + 1];
    // SAFETY: writes at most the length of `text`, which it is given.
    let written = unsafe { GetWindowTextW(window, &mut text) };
    String::from_utf16_lossy(&text[..usize::try_from(written).unwrap_or(0)])
}

/* ---------- whose window ---------- */

/// The program a window belongs to. A Store app's window belongs to Windows' frame, and the app
/// itself to a window inside it.
fn program_of(window: HWND) -> Option<String> {
    let program = owner_of(window)?;
    if file_name(&program) != "ApplicationFrameHost.exe" {
        return Some(program);
    }
    let mut search = Search { frame: &program, inside: None };
    // SAFETY: `search` outlives the call, and `look_inside` is the only one to use the pointer.
    let _ = unsafe { EnumChildWindows(Some(window), Some(look_inside), LPARAM(&raw mut search as isize)) };
    Some(search.inside.unwrap_or(program))
}

struct Search<'a> {
    frame: &'a str,
    inside: Option<String>,
}

/// Goes on until a window of another program.
extern "system" fn look_inside(window: HWND, search: LPARAM) -> BOOL {
    // SAFETY: `program_of` passes its own `Search`, alive and used by nothing else meanwhile.
    let search = unsafe { &mut *(search.0 as *mut Search<'_>) };
    search.inside = owner_of(window).filter(|program| program != search.frame);
    search.inside.is_none().into()
}

struct Process(HANDLE);

impl Drop for Process {
    fn drop(&mut self) {
        // SAFETY: the handle was opened for this owner, which closes it once.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

/// The path of the program whose window it is.
fn owner_of(window: HWND) -> Option<String> {
    /// The longest path Windows can give.
    const MAX_PATH: usize = 32_768;
    let mut id = 0;
    // SAFETY: `id` is writable; a window that is gone leaves it 0.
    unsafe { GetWindowThreadProcessId(window, Some(&mut id)) };
    // SAFETY: takes plain values; the handle goes straight to its owner.
    let process = Process(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id) }.ok()?);
    let mut path = vec![0; MAX_PATH];
    let mut length = MAX_PATH as u32;
    // SAFETY: `path` has room for `length` units, and `length` comes back as what was written.
    unsafe { QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut length) }.ok()?;
    Some(String::from_utf16_lossy(&path[..length as usize]))
}

/* ---------- its name ---------- */

/// The name of a program as Task Manager shows it, from its path.
fn app_name(path: &str) -> Option<String> {
    /// Programs a person has in front in a day; past that, start again.
    const KEPT: usize = 64;
    static NAMES: LazyLock<Mutex<HashMap<String, Option<String>>>> = LazyLock::new(Mutex::default);
    let names = || NAMES.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(name) = names().get(path) {
        return name.clone();
    }
    let name = name_from(path, file_description(path));
    let mut names = names();
    if names.len() >= KEPT {
        names.clear();
    }
    names.insert(path.to_owned(), name.clone());
    name
}

fn name_from(path: &str, description: Option<String>) -> Option<String> {
    /// Windows' own panel, which opens by itself when the pointer passes by.
    const WIDGETS: &str = "Widgets.exe";
    let description = description.unwrap_or_default();
    let file = file_name(path);
    let name = match description.trim() {
        "" if file == WIDGETS => return None,
        WIDGETS => return None,
        "" => without_exe(file).trim(),
        described => described,
    };
    (!name.is_empty()).then(|| name.to_owned())
}

fn file_name(path: &str) -> &str {
    path.trim().rsplit(['\\', '/']).find(|part| !part.is_empty()).unwrap_or("")
}

fn without_exe(file: &str) -> &str {
    match file.len().checked_sub(4).and_then(|at| file.split_at_checked(at)) {
        Some((name, end)) if end.eq_ignore_ascii_case(".exe") => name,
        _ => file,
    }
}

/// The `FileDescription` a program carries, in the first language it lists.
fn file_description(path: &str) -> Option<String> {
    const ENGLISH: [u16; 2] = [0x0409, 0x04e4];
    let path = HSTRING::from(path);
    // SAFETY: `path` is a live, terminated string.
    let size = unsafe { GetFileVersionInfoSizeW(&path, None) };
    if size == 0 {
        return None;
    }
    let mut info = vec![0_u16; (size as usize).div_ceil(2)];
    // SAFETY: `info` has room for `size` bytes.
    unsafe { GetFileVersionInfoW(&path, None, size, info.as_mut_ptr().cast()) }.ok()?;
    let [language, code_page] = match version_value(&info, r"\VarFileInfo\Translation") {
        Some([language, code_page, ..]) => [*language, *code_page],
        _ => ENGLISH,
    };
    let text = version_value(&info, &format!(r"\StringFileInfo\{language:04x}{code_page:04x}\FileDescription"))?;
    // Up to its terminator: the length some programs give for it is wrong.
    let end = text.iter().position(|unit| *unit == 0).unwrap_or(text.len());
    Some(String::from_utf16_lossy(&text[..end]))
}

/// A value of a program's version information, with everything after it.
fn version_value<'a>(info: &'a [u16], name: &str) -> Option<&'a [u16]> {
    let mut value: *mut c_void = std::ptr::null_mut();
    let mut length = 0;
    // SAFETY: `info` was filled by GetFileVersionInfoW; the two outputs are only read as numbers.
    let found = unsafe { VerQueryValueW(info.as_ptr().cast(), &HSTRING::from(name), &mut value, &mut length) };
    if !found.as_bool() || length == 0 {
        return None;
    }
    let at = (value as usize).checked_sub(info.as_ptr() as usize)?;
    info.get(at / 2..)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hidden_window::{HiddenWindow, Kind, Listener};
    use windows::Win32::Foundation::{LRESULT, WPARAM};

    #[test]
    fn the_title_is_there_only_when_asked_for() {
        let word = || name_from("C:/apps/WINWORD.EXE", Some(" Word ".into()));
        let title = || "Secret plan.docx".to_owned();
        assert_eq!(sample_of(word(), false, title), Some(AppSample { app: "Word".into(), title: None }));
        assert_eq!(sample_of(word(), true, title), Some(AppSample { app: "Word".into(), title: Some(title()) }));
    }

    #[test]
    fn the_title_is_never_read_unless_asked_for() {
        let sample = sample_of(Some("Word".into()), false, || panic!("the title was read"));
        assert_eq!(sample, Some(AppSample { app: "Word".into(), title: None }));
    }

    #[test]
    fn a_program_without_a_description_goes_by_its_file_then_by_nothing() {
        let named = |path: &str, description: &str| name_from(path, Some(description.into()));
        assert_eq!(named(r"C:\apps\WINWORD.EXE", "  ").as_deref(), Some("WINWORD"));
        assert_eq!(named("C:/apps/tool.v2.exe", "").as_deref(), Some("tool.v2"));
        assert_eq!(named(r"C:\apps\saver.scr", "").as_deref(), Some("saver.scr"));
        assert_eq!(named(r"C:\apps\é.exe", "").as_deref(), Some("é"));
        assert_eq!(name_from(r"C:\apps\WINWORD.EXE", None).as_deref(), Some("WINWORD"));
        assert_eq!(named("", ""), None);
        assert_eq!(named(r"C:\apps\.exe", ""), None);
        assert_eq!(sample_of(None, true, || panic!("the title was read")), None);
    }

    #[test]
    fn the_widgets_panel_is_not_an_app_in_front() {
        assert_eq!(name_from(r"C:\Windows\Widgets.exe", None), None);
        assert_eq!(name_from(r"C:\Windows\other.exe", Some("Widgets.exe".into())), None);
    }

    #[test]
    fn a_program_of_windows_has_a_description() {
        let windows = std::env::var("SystemRoot").unwrap();
        let explorer = format!(r"{windows}\explorer.exe");
        let described = file_description(&explorer).unwrap();
        assert!(!described.trim().is_empty() && !described.contains('\0'));
        // Asked twice: the second answer is the one kept.
        assert_eq!(app_name(&explorer).as_deref(), Some(described.trim()));
        assert_eq!(app_name(&explorer).as_deref(), Some(described.trim()));
        assert_eq!(file_description(&format!(r"{windows}\win.ini")), None);
        assert_eq!(file_description(&format!(r"{windows}\not-there.exe")), None);
    }

    struct Deaf;

    impl Listener for Deaf {
        fn hear(&self, _: HWND, _: u32, _: WPARAM, _: LPARAM) -> Option<LRESULT> {
            None
        }
    }

    #[test]
    fn a_window_has_a_program_and_a_title() {
        let hidden = HiddenWindow::open("test", Kind::TopLevel, |_| Ok(Deaf)).unwrap();
        let window = hidden.window();
        assert_eq!(title_of(window), "Quart");
        let this = std::env::current_exe().unwrap();
        assert_eq!(program_of(window).map(|p| p.to_lowercase()), Some(this.to_string_lossy().to_lowercase()));
        drop(hidden);
        assert_eq!(title_of(window), "");
        assert_eq!(program_of(window), None);
    }

    #[test]
    fn whatever_is_in_front_is_named_without_its_title() {
        // No window at all is an answer too: a locked session, a build machine.
        if let Some(sample) = quart_core::testing::run(ActiveWindow.sample(false)) {
            assert!(!sample.app.trim().is_empty());
            assert!(sample.title.is_none());
        }
    }
}
