//! Puts the real parts around the tracker, on the engine's thread. No logic here: the tracker's
//! is tested with fakes (`startTracker` in `apps/desktop/src/main/index.ts`).

use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

use quart_core::api::{MAX_THUMB_BYTES, Platform};
use quart_core::bridge::AppView;
use quart_core::config::runtime_api_url;
use quart_core::fs::RealFs;
use quart_core::i18n::Locale;
use quart_core::ids::new_id;
use quart_core::ports::{Log, OpenUrl, PortError};
use quart_core::schedule::{Guard, TokioScheduler};
use quart_core::server_url::ServerSetting;
use quart_core::time::SystemClock;
use quart_os::{ActiveWindow, Dpapi, GdiCapturer, RawInputHook, SystemHandlers, SystemWindow, WebpEncoder, power_events, system};
use quart_signin::BrowserSignIn;
use quart_sync::{ClientOptions, HttpImages, QuartClient, TokenStore};
use quart_tracker::{Tracker, TrackerDeps};

use crate::{built, dev};

const THUMB_TIMEOUT: Duration = Duration::from_secs(15);

/// What the app gives the engine. The calls come from the engine's thread or the system window's:
/// none may wait for the main thread, but `session_end`, which Windows waits for.
pub struct Setup {
    pub data_dir: PathBuf,
    pub on_view: Box<dyn Fn(AppView) + Send>,
    /// A Windows setting changed: the taskbar's theme may have.
    pub settings_changed: Box<dyn Fn() + Send>,
    /// Windows is ending the session: returns once what must be written is written.
    pub session_end: Box<dyn Fn() + Send>,
}

/// The tracker and what must live as long as it.
pub struct Tracking {
    pub tracker: Rc<Tracker>,
    _views: Guard,
    _system: Option<SystemWindow>,
}

#[cfg(test)]
impl Tracking {
    /// A tracker made by a test, for the tests of the commands.
    pub fn around(tracker: Rc<Tracker>) -> Rc<Self> {
        Rc::new(Self { tracker, _views: Guard::new(|| ()), _system: None })
    }
}

/// 0 <= r < 1, with the 53 bits a number holds.
fn random() -> f64 {
    // Windows' random source doesn't fail once it is up. If it did, a screenshot in the middle of
    // its slot is better than none.
    let bits = getrandom::u64().unwrap_or(1 << 63);
    (bits >> 11) as f64 / (1u64 << 53) as f64
}

/// How the sign-in opens its page: in the browser, or in a debug build's file for the tests.
fn sign_in_opener() -> OpenUrl {
    match dev::sign_in_url_file() {
        Some(file) => Rc::new(move |url| Ok(std::fs::write(&file, url)?)),
        None => Rc::new(system::open_url),
    }
}

pub async fn start(setup: Setup) -> Result<Rc<Tracking>, PortError> {
    std::fs::create_dir_all(&setup.data_dir)?;
    let log: Log = Rc::new(|message| log::error!("{message}"));
    let fs = Rc::new(RealFs);
    let development = cfg!(debug_assertions);
    let api_url = runtime_api_url(built::API_URL, development, |name| std::env::var(name).ok());
    let server = Rc::new(ServerSetting::new(api_url));
    let tokens = Rc::new(TokenStore::new(setup.data_dir.join("token.bin"), Rc::new(Dpapi), fs.clone()));
    let client = {
        let (server, tokens) = (server.clone(), tokens.clone());
        QuartClient::new(ClientOptions::new(move || server.url(), move || tokens.current()))
    };

    let (on_power, power) = power_events();
    let handlers = SystemHandlers { power: on_power, settings_changed: setup.settings_changed, session_end: setup.session_end };
    // Without it Quart still tracks; it only doesn't hear of sleep, locks and the taskbar's theme.
    let system = SystemWindow::open(handlers).map_err(|e| log::error!("Windows' events can't be heard: {e}")).ok();

    let tracker = Tracker::new(TrackerDeps {
        data_dir: setup.data_dir,
        fs,
        clock: Rc::new(SystemClock),
        scheduler: Rc::new(TokioScheduler),
        rand: Rc::new(random),
        new_id: Rc::new(new_id),
        power: Rc::new(power),
        client: Rc::new(client),
        tokens,
        sign_in: Rc::new(BrowserSignIn::new(server.clone(), sign_in_opener())),
        input: Rc::new(RawInputHook::new()),
        sampler: Rc::new(ActiveWindow),
        capturer: Rc::new(GdiCapturer),
        encoder: Rc::new(WebpEncoder),
        images: Rc::new(HttpImages::new(MAX_THUMB_BYTES, THUMB_TIMEOUT)),
        platform: Platform::Windows,
        device_name: system::computer_name(),
        system_locale: Locale::pick(&system::display_language()),
        permissions: None,
        open_url: Rc::new(system::open_url),
        server,
        // "Avancé" (another server address) exists in development builds only (spec §4.2).
        custom_server: development,
        seller_contact: built::SELLER_CONTACT.to_owned(),
        log,
    });
    tracker.start().await?;

    let on_view = Rc::new(setup.on_view);
    let send = on_view.clone();
    let views = tracker.on_view(Rc::new(move |view| send(view.clone())));
    on_view(tracker.view());
    Ok(Rc::new(Tracking { tracker, _views: views, _system: system }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_numbers_are_spread_over_zero_to_one() {
        let numbers: Vec<f64> = (0..1000).map(|_| random()).collect();
        assert!(numbers.iter().all(|n| (0.0..1.0).contains(n)));
        assert!(numbers.iter().any(|n| *n < 0.1) && numbers.iter().any(|n| *n > 0.9));
    }
}
