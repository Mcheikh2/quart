//! What survives a restart besides the device key, the outbox and the timer: `session.json`, and
//! the server address of a development build in `config.json`. The TypeScript app wrote the same
//! files, without `signedOut`.

use std::io;
use std::path::PathBuf;
use std::rc::Rc;

use quart_core::api::MeResponse;
use quart_core::bridge::Selection;
use quart_core::fs::write_atomic;
use quart_core::i18n::Locale;
use quart_core::server_url::parse_server_url;
use quart_core::task::LocalFuture;
use quart_core::time::{Ms, parse_iso};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::Tracker;

const SESSION_FILE: &str = "session.json";
/// The app's settings: the server address.
const CONFIG_FILE: &str = "config.json";

/// When this device's timer last stopped, and whether a company status change stopped it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LastStop {
    pub at: String,
    pub by_status: bool,
}

/// How many screenshots this device took of one block.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LastShots {
    pub block_start: String,
    pub taken: u8,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionCache {
    /// The last person signed in on this device. Kept after sign-out: the outbox is theirs.
    pub user_id: Option<String>,
    /// Their last `me` (works offline); hidden from the view while signed out.
    pub me: Option<MeResponse>,
    /// The language chosen in the app; it goes before the account's, for `locale_for` only.
    pub locale: Option<Locale>,
    /// Who chose `locale`: a person (signed in), or `None` when it was chosen on the sign-in
    /// screen, which is for the sign-in that follows (it then becomes that person's). Another
    /// person's sign-in never inherits it.
    pub locale_for: Option<String>,
    /// While the timer runs, the last moment the tracker was known to be alive (a crash leaves it).
    pub last_alive_at: Option<String>,
    /// The project and task this person's timer ran on last (the tray's "Start: …").
    pub last_selection: Option<Selection>,
    pub last_stop: Option<LastStop>,
    /// The latest block with a screenshot: opened again inside it, the app takes no more than what
    /// is left of the company's number.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_shots: Option<LastShots>,
    /// They signed out: a device key whose file couldn't be deleted then is not used again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub signed_out: bool,
}

#[derive(Serialize)]
struct Stored<'a> {
    version: u8,
    #[serde(flatten)]
    cache: &'a SessionCache,
}

impl SessionCache {
    fn file_text(&self) -> serde_json::Result<String> {
        serde_json::to_string(&Stored { version: 1, cache: self })
    }

    /// Whatever can't be read is left out: nothing here is worth refusing to start for.
    fn parse(bytes: &[u8]) -> Self {
        let Ok(Value::Object(file)) = serde_json::from_slice(bytes) else {
            return Self::default();
        };
        Self {
            user_id: text(&file, "userId"),
            me: file.get("me").and_then(parse_me),
            // An older app saved the language without who chose it: it may be anyone's, so it goes.
            locale: text(&file, "locale").filter(|_| file.contains_key("localeFor")).and_then(|l| Locale::parse(&l)),
            locale_for: text(&file, "localeFor"),
            last_alive_at: text(&file, "lastAliveAt").filter(|at| parse_iso(at).is_some()),
            last_selection: file.get("lastSelection").and_then(Value::as_object).and_then(parse_selection),
            last_stop: file.get("lastStop").and_then(Value::as_object).and_then(parse_stop),
            last_shots: file.get("lastShots").and_then(Value::as_object).and_then(parse_shots),
            signed_out: file.get("signedOut") == Some(&Value::Bool(true)),
        }
    }

    /// The person signed in here is `me`.
    pub fn set_person(&mut self, me: &MeResponse) {
        // A language picked on the sign-in screen becomes this person's own choice.
        if self.locale.is_some() && self.locale_for.is_none() {
            self.locale_for = Some(me.user.id.clone());
        }
        self.user_id = Some(me.user.id.clone());
        self.me = Some(me.clone());
        self.signed_out = false;
    }

    /// The screenshots this device already took of `block`.
    pub fn shots_taken_in(&self, block: Ms) -> u8 {
        self.last_shots.as_ref().filter(|shots| parse_iso(&shots.block_start) == Some(block)).map_or(0, |shots| shots.taken)
    }
}

fn text(from: &Map<String, Value>, field: &str) -> Option<String> {
    from.get(field)?.as_str().map(str::to_owned)
}

/// Saved by any version of the app: a `me` this one can't use is as good as none.
fn parse_me(saved: &Value) -> Option<MeResponse> {
    let language = saved.pointer("/user/locale")?.as_str()?;
    Locale::parse(language)?;
    let me: MeResponse = serde_json::from_value(saved.clone()).ok()?;
    (me.company.tracking.screenshots_per_10_min <= 3).then_some(me)
}

fn parse_selection(saved: &Map<String, Value>) -> Option<Selection> {
    let task_id = match saved.get("taskId")? {
        Value::Null => None,
        id => Some(id.as_str()?.to_owned()),
    };
    Some(Selection { project_id: text(saved, "projectId")?, task_id })
}

fn parse_stop(saved: &Map<String, Value>) -> Option<LastStop> {
    let at = text(saved, "at").filter(|at| parse_iso(at).is_some())?;
    Some(LastStop { at, by_status: saved.get("byStatus") == Some(&Value::Bool(true)) })
}

fn parse_shots(saved: &Map<String, Value>) -> Option<LastShots> {
    let block_start = text(saved, "blockStart").filter(|at| parse_iso(at).is_some())?;
    Some(LastShots { block_start, taken: saved.get("taken")?.as_u64()?.try_into().ok()? })
}

impl Tracker {
    pub(crate) fn data_path(&self, name: &str) -> PathBuf {
        self.deps.data_dir.join(name)
    }

    pub(crate) async fn load_cache(&self) -> SessionCache {
        match self.deps.fs.read(&self.data_path(SESSION_FILE)).await {
            Ok(bytes) => SessionCache::parse(&bytes),
            Err(_) => SessionCache::default(),
        }
    }

    /// Changes the cache and saves it in the background.
    pub(crate) fn update_cache(self: &Rc<Self>, change: impl FnOnce(&mut SessionCache)) {
        let saved = self.save_cache(change);
        let this = self.clone();
        self.bg(async move {
            if let Err(e) = saved.await {
                this.log(&format!("Could not save the session: {e}"));
            }
        });
    }

    /// Changes the cache and saves it as it stands now: one write at a time, the latest state last.
    pub(crate) fn save_cache(self: &Rc<Self>, change: impl FnOnce(&mut SessionCache)) -> LocalFuture<io::Result<()>> {
        let text = {
            let mut cache = self.cache.borrow_mut();
            change(&mut cache);
            cache.file_text()
        };
        let this = self.clone();
        self.cache_writes.run(async move { this.write_file(SESSION_FILE, text).await })
    }

    async fn write_file(&self, name: &str, text: serde_json::Result<String>) -> io::Result<()> {
        write_atomic(&*self.deps.fs, &self.data_path(name), text?.as_bytes()).await
    }

    /// Reads the saved server address; a missing, unreadable or no longer valid one means the
    /// default, and so does any in a build with one fixed server.
    pub(crate) async fn load_config(&self) {
        if !self.deps.custom_server {
            return;
        }
        let Ok(bytes) = self.deps.fs.read(&self.data_path(CONFIG_FILE)).await else {
            return;
        };
        let Ok(saved) = serde_json::from_slice::<Value>(&bytes) else {
            return;
        };
        self.deps.server.set(saved.get("serverUrl").and_then(Value::as_str).and_then(parse_server_url));
    }

    pub(crate) async fn save_config(&self) -> io::Result<()> {
        let server = &self.deps.server;
        let url = (!server.is_default()).then(|| server.url());
        self.write_file(CONFIG_FILE, Ok(serde_json::json!({ "version": 1, "serverUrl": url }).to_string())).await
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn me() -> Value {
        json!({
            "user": { "id": "u1", "name": "Sara", "email": "sara@demo.quart", "locale": "fr" },
            "membership": { "id": "m1", "role": "employee" },
            "company": { "id": "c1", "name": "Demo", "timezone": "Europe/Paris", "status": "active",
                "tracking": { "screenshotsPer10Min": 1, "blurScreenshots": false, "idleMinutes": 5, "trackWindowTitles": false, "trackFullUrls": false } },
            "projects": [{ "id": "p1", "name": "Site", "tasks": [{ "id": "k1", "name": "Design" }] }],
        })
    }

    fn parse(file: &Value) -> SessionCache {
        SessionCache::parse(file.to_string().as_bytes())
    }

    #[test]
    fn a_file_of_the_typescript_app_loads_and_is_written_back_the_same() {
        let mut file = json!({
            "version": 1, "userId": "u1", "me": me(), "locale": "en", "localeFor": "u1",
            "lastAliveAt": "2026-11-09T09:04:00.000Z",
            "lastSelection": { "projectId": "p1", "taskId": null },
            "lastStop": { "at": "2026-11-09T09:05:00.000Z", "byStatus": true },
        });
        let cache = parse(&file);
        assert_eq!(cache.locale, Some(Locale::En));
        assert_eq!(cache.last_selection, Some(Selection { project_id: "p1".into(), task_id: None }));
        // The same number to JavaScript, not to `Value`.
        *file.pointer_mut("/me/company/tracking/idleMinutes").unwrap() = json!(5.0);
        assert_eq!(serde_json::from_str::<Value>(&cache.file_text().unwrap()).unwrap(), file);
    }

    #[test]
    fn an_empty_cache_says_null_for_everything() {
        let text = SessionCache::default().file_text().unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&text).unwrap(),
            json!({ "version": 1, "userId": null, "me": null, "locale": null, "localeFor": null, "lastAliveAt": null,
                "lastSelection": null, "lastStop": null })
        );
    }

    #[test]
    fn the_screenshots_of_the_latest_block_are_counted_for_that_block_only() {
        let block = parse_iso("2026-11-09T09:00:00.000Z").unwrap();
        let file = json!({ "lastShots": { "blockStart": "2026-11-09T09:00:00.000Z", "taken": 2 } });
        let cache = parse(&file);
        assert_eq!((cache.shots_taken_in(block), cache.shots_taken_in(block + 600_000)), (2, 0));
        let written: Value = serde_json::from_str(&cache.file_text().unwrap()).unwrap();
        assert_eq!(written["lastShots"], file["lastShots"]);
        for bad in [
            json!({ "blockStart": "now", "taken": 1 }),
            json!({ "blockStart": "2026-11-09T09:00:00.000Z", "taken": -1 }),
            json!(2),
        ] {
            assert_eq!(parse(&json!({ "lastShots": bad })), SessionCache::default(), "{bad}");
        }
    }

    #[test]
    fn a_language_nobody_is_known_to_have_chosen_is_not_kept() {
        assert_eq!(parse(&json!({ "locale": "en" })).locale, None);
        assert_eq!(parse(&json!({ "locale": "en", "localeFor": null })).locale, Some(Locale::En));
        assert_eq!(parse(&json!({ "locale": "de", "localeFor": null })).locale, None);
    }

    #[test]
    fn what_cannot_be_read_is_left_out_and_the_rest_stays() {
        assert_eq!(SessionCache::parse(b"not json"), SessionCache::default());
        assert_eq!(parse(&json!([1])), SessionCache::default());
        let cache = parse(&json!({
            "userId": "u1", "lastAliveAt": "yesterday", "lastSelection": { "projectId": "p1" }, "lastStop": { "at": 3 },
        }));
        assert_eq!(cache, SessionCache { user_id: Some("u1".into()), ..SessionCache::default() });
    }

    #[test]
    fn a_me_this_app_cannot_use_is_none() {
        assert!(parse(&json!({ "me": me() })).me.is_some());
        for (path, value) in [
            ("/user/locale", json!("de")),
            ("/company/tracking/screenshotsPer10Min", json!(4)),
            ("/company/tracking/idleMinutes", json!("5")),
            ("/projects", json!(null)),
        ] {
            let mut bad = me();
            *bad.pointer_mut(path).unwrap() = value;
            assert_eq!(parse(&json!({ "me": bad })).me, None, "{path}");
        }
    }
}
