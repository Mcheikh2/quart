//! Files the TypeScript app wrote must still load. They are written here as it writes them
//! (`saveCache`, `saveConfig`, `createFileTimerStore`, `outboxFileText`), so a change of format on
//! the Rust side shows even when it reads back what it wrote itself.

mod common;

use std::rc::Rc;

use common::*;
use quart_core::i18n::Locale;
use quart_core::server_url::ServerSetting;
use quart_tracker::TrackerDeps;
use serde_json::{Value, json};

const E1: &str = "11111111-1111-4111-8111-111111111111";
const OTHER_SERVER: &str = "https://quart.example.com";

/// session.json, with Sara's choices.
fn session() -> Value {
    json!({
        "version": 1,
        "userId": U1,
        "me": {
            "user": { "id": U1, "name": "Sara", "email": SARA, "locale": "fr" },
            "membership": { "id": "m1", "role": "employee" },
            "company": {
                "id": "c1", "name": "Demo", "timezone": "Europe/Paris", "status": "active",
                "tracking": {
                    "screenshotsPer10Min": 1, "blurScreenshots": false, "idleMinutes": 5,
                    "trackWindowTitles": false, "trackFullUrls": false
                }
            },
            "projects": [{ "id": P1, "name": "Site", "tasks": [{ "id": K1, "name": "Design" }] }]
        },
        "locale": "en",
        "localeFor": U1,
        "lastAliveAt": iso("08:59:00"),
        "lastSelection": { "projectId": P1, "taskId": K1 },
        "lastStop": { "at": iso("08:30:00"), "byStatus": true }
    })
}

#[test]
fn a_session_a_running_timer_and_a_server_address_are_taken_up_at_launch_offline() {
    scenario(async |h| {
        h.write_json("session.json", &session());
        h.write_json("config.json", &json!({ "version": 1, "serverUrl": OTHER_SERVER }));
        h.write_json(
            "timer.json",
            &json!({ "status": "running", "entryId": E1, "projectId": P1, "taskId": K1, "startedAt": iso("08:50:00") }),
        );
        h.tokens.set(Some("tok-sara@demo.quart"));
        refuse(&h.api.me, offline());
        refuse(&h.api.running, offline());
        refuse(&h.api.own_summary, offline());
        let server = Rc::new(ServerSetting::new(DEFAULT_SERVER));
        let tr = h.start_with(TrackerDeps { server: server.clone(), ..h.deps() }).await;

        assert_eq!(server.url(), OTHER_SERVER);
        let view = tr.view();
        assert!(view.signed_in && !view.online);
        assert_eq!((user_name(&view), view.locale), (Some("Sara"), Locale::En));
        assert_eq!(view.projects.len(), 1);
        assert_eq!((view.last_stopped_at, view.last_stop_by_status), (Some(iso("08:30:00")), true));
        // Last seen a minute ago: it counts on, and nothing is asked.
        assert_eq!(running_id(&tr), E1);
        assert_eq!(idle_since(&tr), None);
        assert!(h.hook.is_active());
    });
}

#[test]
fn a_queue_set_aside_comes_back_at_its_owners_sign_in() {
    scenario(async |h| {
        let change = |id: &str, ended_at: Value| {
            json!({
                "id": id, "kind": "entry", "entryId": E1, "attempts": 3, "nextAttemptAt": iso("23:00:00"),
                "body": { "projectId": P1, "taskId": null, "startedAt": iso("08:00:00"), "endedAt": ended_at, "source": "desktop" }
            })
        };
        let aside = json!({
            "userId": U1,
            "serverUrl": DEFAULT_SERVER,
            "version": 1,
            "ops": [change("op-1", Value::Null), change("op-2", iso("08:20:00").into())],
            "acceptedEntryIds": []
        });
        h.write_json(&format!("outbox.prev-{U1}-2026-11-08T17-00-00-000Z.json"), &aside);
        let tr = h.boot().await;
        // Due at once again, whatever its last attempt left.
        assert_eq!(h.ends_sent(E1), [None, Some(iso("08:20:00"))]);
        assert_eq!(tr.view().pending, 0);
        assert!(h.files_starting("outbox.prev-").is_empty());
    });
}
