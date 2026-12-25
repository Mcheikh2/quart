//! `Quart.exe --smoke`: proves that the parts Quart needs of Windows work in this build, as
//! `scripts/smoke-native.ts` did for the native modules. It opens no window and writes no file,
//! and what it captures is dropped at once.

use std::collections::HashMap;
use std::future::Future;
use std::rc::Rc;
use std::time::Duration;

use quart_core::ports::{
    CompositeLayout, DisplayImage, InputHook, PortError, ScreenCapturer, SecretCipher, ShotEncoder, Tile, WindowSampler,
};
use quart_core::task::LocalFuture;
use quart_os::{ActiveWindow, Dpapi, GdiCapturer, RawInputHook, WebpEncoder};
use tokio::task::{LocalSet, spawn_local};

/// Longer than any part takes on a slow computer.
const PART_LIMIT: Duration = Duration::from_secs(30);

type Part = (&'static str, LocalFuture<Result<(), PortError>>);

/// Runs the parts one after the other; the error names the one that failed.
async fn run_parts(parts: Vec<Part>) -> Result<Vec<&'static str>, String> {
    let mut passed = Vec::new();
    for (name, part) in parts {
        // In a task: a part that panics has failed, like any other.
        match tokio::time::timeout(PART_LIMIT, spawn_local(part)).await {
            Ok(Ok(Ok(()))) => passed.push(name),
            Ok(Ok(Err(e))) => return Err(format!("{name}: {e}")),
            Ok(Err(_)) => return Err(format!("{name}: it broke off")),
            Err(_) => return Err(format!("{name}: no answer")),
        }
    }
    Ok(passed)
}

fn part<F: Future<Output = Result<(), PortError>> + 'static>(name: &'static str, work: impl FnOnce() -> F + 'static) -> Part {
    (name, Box::pin(async move { work().await }))
}

/// A drawn picture: a display of 64 × 64 in one colour.
async fn encode() -> Result<(), PortError> {
    const SIDE: u32 = 64;
    let drawn = DisplayImage { width: SIDE, height: SIDE, bgrx: [0x30, 0x24, 0x1b, 0].repeat((SIDE * SIDE) as usize) };
    let tile = Tile { id: "drawn".into(), left: 0, top: 0, width: SIDE, height: SIDE };
    let layout = CompositeLayout { width: SIDE, height: SIDE, scale: 1.0, tiles: vec![tile] };
    let shot = WebpEncoder.encode(HashMap::from([("drawn".to_owned(), drawn)]), layout, true).await?;
    let webp = |bytes: &[u8]| bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP");
    if webp(&shot.full) && webp(&shot.thumb) { Ok(()) } else { Err("not a WebP picture".into()) }
}

/// Nothing is kept. No picture at all is fine: a locked session or a build agent has no display.
async fn capture() -> Result<(), PortError> {
    GdiCapturer.capture_all().await.map(drop)
}

/// The name of the app in front, never its title. None is fine, for the same reason.
async fn app_in_front() -> Result<(), PortError> {
    drop(ActiveWindow.sample(false).await);
    Ok(())
}

async fn encryption() -> Result<(), PortError> {
    if !Dpapi.available() {
        return Err("not available for this Windows user".into());
    }
    let plain = b"quart";
    let sealed = Dpapi.encrypt(plain)?;
    if sealed == plain || Dpapi.decrypt(&sealed)? != plain {
        return Err("what was encrypted does not read back".into());
    }
    Ok(())
}

/// Started and stopped at once: nothing is counted.
async fn input() -> Result<(), PortError> {
    let hook = RawInputHook::new();
    hook.start(Rc::new(|_, _| {}))?;
    hook.stop();
    Ok(())
}

/// What the terminal reads, and the exit code.
fn verdict(result: Result<Vec<&'static str>, String>) -> (String, i32) {
    match result {
        Ok(passed) => (format!("native ok: {}", passed.join(", ")), 0),
        Err(failed) => (format!("native FAIL: {failed}"), 1),
    }
}

pub fn run() -> i32 {
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(e) => {
            say(&format!("native FAIL: runtime: {e}"));
            return 1;
        }
    };
    let parts = vec![
        part("encode", encode),
        part("capture", capture),
        part("app in front", app_in_front),
        part("encryption", encryption),
        part("input", input),
    ];
    let (line, code) = verdict(LocalSet::new().block_on(&runtime, run_parts(parts)));
    say(&line);
    code
}

/// Prints to whoever started this: a release build has no console of its own, so it borrows the
/// terminal's when the output isn't already read by a script.
fn say(line: &str) {
    use std::io::Write;
    #[cfg(windows)]
    {
        use windows::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_OUTPUT_HANDLE};
        // SAFETY: plain calls without pointers; the handle is only looked at.
        unsafe {
            if !GetStdHandle(STD_OUTPUT_HANDLE).is_ok_and(|h| !h.is_invalid()) {
                // Fails without a terminal behind it: the exit code still tells.
                let _ = AttachConsole(ATTACH_PARENT_PROCESS);
            }
        }
    }
    let _ = writeln!(std::io::stdout(), "{line}");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(parts: Vec<Part>) -> (String, i32) {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        verdict(LocalSet::new().block_on(&runtime, run_parts(parts)))
    }

    #[test]
    fn every_part_that_works_is_named() {
        let parts = vec![part("encode", || async { Ok(()) }), part("input", || async { Ok(()) })];
        assert_eq!(run(parts), ("native ok: encode, input".to_owned(), 0));
    }

    #[test]
    fn the_part_that_fails_or_breaks_off_is_named_and_the_rest_is_not_run() {
        let never = || part("input", || async { panic!("must not run") });
        let fails = part("capture", || async { Err("no screen".into()) });
        assert_eq!(run(vec![fails, never()]), ("native FAIL: capture: no screen".to_owned(), 1));
        let breaks = part("encode", || async { panic!("a bug (expected in this test)") });
        assert_eq!(run(vec![breaks, never()]), ("native FAIL: encode: it broke off".to_owned(), 1));
    }
}
