//! The views of `test/fixtures/view.ts`.

use quart_core::api::Platform;
use quart_core::bridge::AppView;
use quart_core::time::{Ms, parse_iso};
use serde_json::json;

pub const P1: &str = "44444444-4444-4444-8444-444444444444";
pub const K1: &str = "66666666-6666-4666-8666-666666666666";

/// 2026-11-09 14:28:36 in Paris (UTC+1).
pub fn now() -> Ms {
    parse_iso("2026-11-09T13:28:36.000Z").unwrap()
}

/// Signed in, stopped, in French, for Camille.
pub fn view() -> AppView {
    let view: AppView = serde_json::from_value(json!({
        "signedIn": true,
        "browserSignIn": false,
        "locale": "fr",
        "platform": "windows",
        "user": { "name": "Camille Roux", "email": "camille@carthagestudio.tn", "locale": "fr" },
        "company": {
            "name": "Carthage Studio",
            "status": "active",
            "tracking": {
                "screenshotsPer10Min": 1, "blurScreenshots": false, "idleMinutes": 5,
                "trackWindowTitles": false, "trackFullUrls": false,
            },
        },
        "projects": [
            { "id": P1, "name": "Refonte portail Atlas", "tasks": [{ "id": K1, "name": "Maquettes de l'espace client" }] },
            { "id": "55555555-5555-4555-8555-555555555555", "name": "Application mobile Sfax", "tasks": [] },
        ],
        "timer": { "status": "stopped" },
        "today": { "workedSeconds": 3 * 3600 + 46 * 60, "activity": null },
        "week": { "workedSeconds": 20 * 3600 + 31 * 60 },
        "lastShot": null,
        "lastShotDisplays": null,
        "idlePrompt": null,
        "notices": [],
        "online": true,
        "pending": 0,
        "lastSyncAt": "2026-11-09T11:05:00.000Z",
        "persistentSession": true,
        "serverUrl": "http://localhost:3000",
        "defaultServerUrl": "http://localhost:3000",
        "lastStoppedAt": "2026-11-09T11:04:00.000Z",
        "lastStopByStatus": false,
        "lastSelection": { "projectId": P1, "taskId": K1 },
        "sellerContact": "contact@quart.app",
    }))
    .unwrap();
    assert_eq!(view.platform, Platform::Windows);
    view
}

/// The same with the timer running for 2 h 14 min 36 s.
pub fn running_view() -> AppView {
    let mut view = view();
    view.timer = serde_json::from_value(json!({
        "status": "running",
        "entryId": "77777777-7777-4777-8777-777777777777",
        "projectId": P1,
        "taskId": K1,
        "startedAt": "2026-11-09T11:14:00.000Z",
    }))
    .unwrap();
    view.today.worked_seconds = 5 * 3600 + 2 * 60;
    view
}

pub fn signed_out_view() -> AppView {
    AppView { signed_in: false, user: None, company: None, projects: vec![], ..view() }
}
