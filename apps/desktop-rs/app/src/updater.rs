//! Updates (`apps/desktop/src/main/updater.ts`): checked at launch and every 6 h, downloaded, and
//! installed when Quart quits. A build without a feed and its key has no updates, and nothing
//! touches the network for them.

use std::fmt::Display;
use std::future::Future;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use quart_core::config::UpdateFeed;
use quart_core::server_url::secure_url;
use quart_sync::system_proxy;
use serde_json::{Value, json};
use tauri::{AppHandle, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::time::MissedTickBehavior;

pub const UPDATE_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// The updater's settings for this build's feed, or `None` when updates are off: no feed, no key,
/// or an address that isn't https (plain http only on this computer). An update must be signed by
/// the key, for the version the feed announces: an older installer can't be passed off as new.
pub fn plugin_config(feed: Option<&UpdateFeed>) -> Option<Value> {
    let feed = feed?;
    let (url, key) = (feed.url.trim(), feed.public_key.trim());
    if url.is_empty() || key.is_empty() {
        return None;
    }
    let Some(address) = secure_url(url) else {
        log::error!("Updates are off: the update feed must be an https address");
        return None;
    };
    Some(json!({
        "endpoints": [url],
        "pubkey": key,
        "requireSignedVersion": true,
        // Only ever true for a feed on this computer, which `secure_url` has just checked.
        "dangerousInsecureTransportProtocol": address.scheme() == "http",
        "windows": { "installMode": "quiet" },
    }))
}

/// Checks at once, then every `UPDATE_INTERVAL`. A check that fails is logged, one that hangs is
/// given up for the next.
pub async fn check_regularly<E: Display, F: Future<Output = Result<(), E>>>(check: impl Fn() -> F, log: impl Fn(&str)) {
    let mut ticks = tokio::time::interval(UPDATE_INTERVAL);
    ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        ticks.tick().await;
        match tokio::time::timeout(UPDATE_INTERVAL / 2, check()).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => log(&format!("Update check failed: {e}")),
            Err(_) => log("Update check failed: it took too long"),
        }
    }
}

/// The update downloaded and waiting for Quart to quit.
#[derive(Default)]
pub struct Updates {
    ready: Mutex<Option<(Update, Vec<u8>)>>,
}

impl Updates {
    /// Looks for a newer version and downloads it. Its signature is checked before it is kept.
    pub async fn check<R: Runtime>(&self, app: &AppHandle<R>) -> tauri_plugin_updater::Result<()> {
        let updater = app.updater_builder().configure_client(|client| client.proxy(system_proxy())).build()?;
        let Some(update) = updater.check().await? else { return Ok(()) };
        let have = |ready: &Option<(Update, Vec<u8>)>| ready.as_ref().is_some_and(|(u, _)| u.version == update.version);
        if have(&self.ready.lock().unwrap_or_else(PoisonError::into_inner)) {
            return Ok(());
        }
        let installer = update.download(|_, _| {}, || {}).await?;
        *self.ready.lock().unwrap_or_else(PoisonError::into_inner) = Some((update, installer));
        Ok(())
    }

    /// Starts the installer of the update that waits and ends the process; returns when there is
    /// none. Only once nothing is left to do: Quart must not be opened again after it.
    pub fn install(&self) {
        let ready = self.ready.lock().unwrap_or_else(PoisonError::into_inner).take();
        let Some((update, installer)) = ready else { return };
        if let Err(e) = update.restart_after_install(false).install(installer) {
            log::error!("The update could not be installed: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::sync::Arc;

    use serde::Deserialize;
    use tauri::test::{MockRuntime, mock_builder};
    use tauri_plugin_updater::{Config, Error};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    fn feed(url: &str) -> UpdateFeed {
        UpdateFeed { url: url.into(), public_key: "key".into() }
    }

    /// The settings as the updater reads them.
    fn settings(url: &str) -> Option<Config> {
        plugin_config(Some(&feed(url))).map(|v| Config::deserialize(v).unwrap())
    }

    #[test]
    fn off_without_a_feed_or_its_key() {
        assert_eq!(plugin_config(None), None);
        for url in ["", "   "] {
            assert_eq!(plugin_config(Some(&feed(url))), None);
        }
        assert_eq!(plugin_config(Some(&UpdateFeed { public_key: " ".into(), ..feed("https://updates.example.com/q") })), None);
    }

    #[test]
    fn the_feed_is_used_as_given_and_only_a_signed_version_is_accepted() {
        let config = settings(" https://updates.example.com/quart/latest.json ").unwrap();
        assert_eq!(config.endpoints, ["https://updates.example.com/quart/latest.json".parse().unwrap()]);
        assert_eq!(config.pubkey, "key");
        assert!(config.require_signed_version && !config.allow_downgrades);
        assert!(!config.dangerous_insecure_transport_protocol);
        assert!(!config.dangerous_accept_invalid_certs && !config.dangerous_accept_invalid_hostnames);
    }

    #[test]
    fn only_an_https_feed_is_used_plain_http_only_on_this_computer() {
        // The app is unsigned: an installer fetched over plain http could be swapped on the way.
        for url in [
            "http://updates.example.com/quart",
            "ftp://updates.example.com/quart",
            "file:///C:/updates",
            "https://user:pw@updates.example.com/quart",
            "not a url",
        ] {
            assert_eq!(plugin_config(Some(&feed(url))), None, "{url}");
        }
        for url in ["http://localhost:3100/updates", "http://127.0.0.1/u", "http://[::1]:8080/u", " https://u.example.com/q "] {
            let config = settings(url).unwrap_or_else(|| panic!("{url}"));
            assert_eq!(config.endpoints, [url.trim().parse().unwrap()]);
            assert_eq!(config.dangerous_insecure_transport_protocol, url.starts_with("http:"));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn checks_at_launch_and_every_six_hours() {
        assert_eq!(UPDATE_INTERVAL, Duration::from_millis(6 * 60 * 60 * 1000));
        let checks = Cell::new(0);
        let check = || {
            checks.set(checks.get() + 1);
            async { Ok::<_, String>(()) }
        };
        let run = |time| tokio::time::timeout(time, check_regularly(check, |m| panic!("{m}")));
        assert!(run(Duration::from_millis(1)).await.is_err());
        assert_eq!(checks.replace(0), 1);
        assert!(run(UPDATE_INTERVAL + Duration::from_secs(1)).await.is_err());
        assert_eq!(checks.replace(0), 2);
        assert!(run(UPDATE_INTERVAL * 3 - Duration::from_secs(1)).await.is_err());
        assert_eq!(checks.get(), 3);
    }

    #[tokio::test(start_paused = true)]
    async fn a_check_that_fails_or_hangs_is_logged_and_the_next_one_still_comes() {
        let (checks, logged) = (Cell::new(0), RefCell::new(Vec::new()));
        let check = || {
            checks.set(checks.get() + 1);
            let nth = checks.get();
            async move { if nth == 2 { std::future::pending().await } else { Err("offline") } }
        };
        let regular = check_regularly(check, |m| logged.borrow_mut().push(m.to_owned()));
        assert!(tokio::time::timeout(UPDATE_INTERVAL * 2 + Duration::from_secs(1), regular).await.is_err());
        assert_eq!(checks.get(), 3);
        let offline = "Update check failed: offline";
        assert_eq!(*logged.borrow(), [offline, "Update check failed: it took too long", offline]);
    }

    /* ---------- a feed on this computer ---------- */

    const INSTALLER: &str = "a newer Quart";
    /// What `tauri signer` made of `INSTALLER`, with a key made for this test and thrown away:
    /// for version 9.9.9 (as `tauri build` signs), for 0.0.9, and for no version in particular.
    const PUBLIC_KEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQ5MkU4NTMwOEE1MzQxQjQKUldTMFFWT0tNSVV1U1ZEUEFNOGpUSDE5NGxTN09kWjlpTlJjaDJOSVN0SzZOMjcxQlhId1FEcjYK";
    const FOR_9_9_9: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTMFFWT0tNSVV1U1Z6c29PNDhZWEdHYVBCY2FodUsvTk11RzNZbi9JcUs1NEJzdHZOKzJIaE15L2pHaVZLUmN5VTBKaHdHK3VWTXdxTW1Lckl6U3JmWE5rTmZlamRFdGdVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MjE4OTUzCWZpbGU6UXVhcnRfOS45LjlfeDY0LXNldHVwLmV4ZQl2ZXJzaW9uOjkuOS45CkNmQllFWmNXS3VVa2FvQUVxb3VFN0cwVlN6bEQxc0FaamdsOVN2Nmdmb3BjLzlPNXJTRHZ0MG5UNi9LK2ZSK3VoUjVaK2I0NXZ0ZHlENEszZTdkZUF3PT0K";
    const FOR_0_0_9: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTMFFWT0tNSVV1U2Y1eUhrQlJmcnMrRHd2ZkJObE9xS0s4aEV1cGZmRDN4NEY4VHVGNm1yK2hRY0xuUUN5ZUwyV1NzWk5LVFdyTmJBSFd6OEFoMmYwS2FQT0srWmpLVlF3PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MjE4OTU0CWZpbGU6UXVhcnRfOS45LjlfeDY0LXNldHVwLmV4ZQl2ZXJzaW9uOjAuMC45CjhxU0QyL2R4YzBEc3FQVlRoalY0dXlnT2pGQklJdlU3WlpLNXdkM3U5eGJDWTZnbWpjUGN1RzhDVnZVZEpYUHRoSEhCZTR2R1RXZmM4WkVIL2ZVWEJ3PT0K";
    const FOR_NONE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTMFFWT0tNSVV1U1dseHNNWUxYYXhDMzQvT1o1dWNiUmhtajcwVHlXNXBIMmhBUGVySzBYMUNUR2ZncG00M2s0SnVmUldkNGdFeVVEWGFpVk9LL0kxcUxCOEJjNElCV2c4PQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MjE4OTU1CWZpbGU6UXVhcnRfOS45LjlfeDY0LXNldHVwLmV4ZQpWRkQyVml1Wmx1eCtzODRaeEdQaElXQUFOTzVSYnNTMGlxVU0yYi91RGxpRE5rMjhYYXZ0MTdrdkE3T1V0eGtzUHFzVWs1QnNTRklLYXJBK3dyWHpEdz09Cg==";

    /// This app, 0.1.0, with a feed that offers `version`, and what the feed is asked for.
    async fn offered(
        version: &str,
        signature: &str,
        installer: &'static str,
    ) -> (tauri::App<MockRuntime>, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}", listener.local_addr().unwrap());
        let this_one = tauri_plugin_updater::target().unwrap(); // windows-x86_64
        let platforms = json!({ this_one: { "url": format!("{at}/setup.exe"), "signature": signature } });
        let latest = json!({ "version": version, "platforms": platforms }).to_string();
        let asked = Arc::<Mutex<Vec<String>>>::default();
        let log = asked.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(stream.read_u8().await.unwrap());
                }
                let path = String::from_utf8(head).unwrap().split(' ').nth(1).unwrap().to_owned();
                let body = if path == "/setup.exe" { installer } else { &latest };
                log.lock().unwrap().push(path);
                let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n", body.len());
                stream.write_all((head + body).as_bytes()).await.unwrap();
            }
        });
        let feed = UpdateFeed { url: format!("{at}/latest.json"), public_key: PUBLIC_KEY.into() };
        let mut context = tauri::generate_context!(test = true);
        context.config_mut().plugins.0.insert("updater".into(), plugin_config(Some(&feed)).unwrap());
        let app = mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context).unwrap();
        (app, asked)
    }

    /// The version that waits for Quart to quit, and its installer.
    fn waiting(updates: &Updates) -> Option<(String, Vec<u8>)> {
        updates.ready.lock().unwrap().as_ref().map(|(update, installer)| (update.version.clone(), installer.clone()))
    }

    #[tokio::test]
    async fn a_newer_version_is_downloaded_once_and_waits_for_the_quit() {
        let (app, asked) = offered("9.9.9", FOR_9_9_9, INSTALLER).await;
        let updates = Updates::default();
        for _ in 0..2 {
            updates.check(app.handle()).await.unwrap();
            assert_eq!(waiting(&updates), Some(("9.9.9".into(), INSTALLER.into())));
        }
        assert_eq!(*asked.lock().unwrap(), ["/latest.json", "/setup.exe", "/latest.json"]);
    }

    #[tokio::test]
    async fn the_same_version_or_an_older_one_is_no_update() {
        for version in ["0.1.0", "0.0.9"] {
            let (app, asked) = offered(version, FOR_0_0_9, INSTALLER).await;
            let updates = Updates::default();
            updates.check(app.handle()).await.unwrap();
            assert_eq!(waiting(&updates), None, "{version}");
            assert_eq!(*asked.lock().unwrap(), ["/latest.json"], "{version}");
        }
    }

    #[tokio::test]
    async fn an_installer_that_was_changed_or_is_signed_for_another_version_is_refused() {
        for (signature, installer) in [(FOR_9_9_9, "another program"), (FOR_0_0_9, INSTALLER), (FOR_NONE, INSTALLER)] {
            let (app, asked) = offered("9.9.9", signature, installer).await;
            let updates = Updates::default();
            let refused = updates.check(app.handle()).await.unwrap_err();
            let expected = match (signature, installer) {
                (_, "another program") => matches!(refused, Error::Minisign(_)),
                (FOR_0_0_9, _) => matches!(refused, Error::SignedVersionMismatch { .. }),
                _ => matches!(refused, Error::MissingSignedVersion),
            };
            assert!(expected, "{refused}");
            assert_eq!(waiting(&updates), None);
            assert_eq!(asked.lock().unwrap().len(), 2);
        }
    }
}
