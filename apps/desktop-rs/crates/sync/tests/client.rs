//! The API client over real sockets (`apps/desktop/test/client.test.ts`).

mod common;

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::time::Duration;

use common::{Reply, Request, TestServer, answer, head, json};
use quart_core::api::*;
use quart_core::errors::ClientError;
use quart_core::ports::QuartApi;
use quart_core::testing::run;
use quart_sync::{ClientOptions, QuartClient};
use serde_json::{Value, json as value};

const ID: &str = "11111111-1111-4111-8111-111111111111";
const P1: &str = "44444444-4444-4444-8444-444444444444";

fn client(url: &str, token: Option<&str>) -> QuartClient {
    let (url, token) = (url.to_owned(), token.map(str::to_owned));
    QuartClient::new(ClientOptions::new(move || url.clone(), move || token.clone()))
}

fn me() -> Value {
    value!({
        "user": { "id": ID, "name": "Sara", "email": "sara@demo.quart", "locale": "fr" },
        "membership": { "id": P1, "role": "member" },
        "company": { "id": P1, "name": "Demo", "timezone": "Europe/Paris", "status": "active",
            "tracking": { "screenshotsPer10Min": 1, "blurScreenshots": false, "idleMinutes": 5, "trackWindowTitles": false, "trackFullUrls": false } },
        "projects": [],
    })
}

fn entry() -> Value {
    value!({ "id": ID, "projectId": P1, "taskId": null, "startedAt": "2026-11-08T09:00:00.000Z", "endedAt": null, "source": "desktop", "workDay": "2026-11-08" })
}

fn upsert() -> EntryUpsert {
    EntryUpsert {
        project_id: P1.into(),
        task_id: None,
        started_at: "2026-11-08T09:00:00.000Z".into(),
        ended_at: None,
        source: EntrySource::Desktop,
    }
}

fn block() -> BlockUpload {
    BlockUpload {
        entry_id: ID.into(),
        block_start: "2026-11-08T09:10:00.000Z".into(),
        tracked_seconds: 600,
        active_seconds: 300,
        keyboard_seconds: 100,
        mouse_seconds: 250,
        idle_seconds: 0,
        apps: vec![AppUsageUpload { kind: UsageKind::App, name: " Code ".into(), title: None, seconds: 600 }],
    }
}

fn grant() -> DeviceCodeRequest {
    DeviceCodeRequest { code: "c".repeat(43), verifier: "v_-".repeat(14) + "v" }
}

fn unexpected() -> ClientError {
    ClientError::network("Unexpected answer from the server")
}

fn network_failed() -> ClientError {
    ClientError::network("Network request failed")
}

/// An address nothing listens on.
async fn dead_address() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    format!("http://{}", listener.local_addr().unwrap())
}

#[test]
fn it_sends_the_device_key_and_reads_json() {
    run(async {
        let server = TestServer::start(|_| json(200, value!({ "entry": null }))).await;
        let running = client(&format!("{}/", server.url), Some("tok")).running().await.unwrap();
        assert_eq!(running, RunningEntryResponse { entry: None });
        let sent = &server.requests()[0];
        assert_eq!((sent.method.as_str(), sent.path.as_str()), ("GET", "/api/v1/entries/running"));
        assert_eq!(sent.header("authorization"), Some("Bearer tok"));
        assert_eq!(sent.header("accept"), Some("application/json"));
        assert_eq!(sent.header("content-type"), None);
    });
}

#[test]
fn the_server_address_and_the_key_are_read_on_every_request() {
    run(async {
        let one = TestServer::start(|_| json(200, value!({ "entry": null }))).await;
        let two = TestServer::start(|_| json(200, value!({ "entry": null }))).await;
        let now = Rc::new(RefCell::new((one.url.clone(), None::<String>)));
        let (base, token) = (now.clone(), now.clone());
        let client = QuartClient::new(ClientOptions::new(move || base.borrow().0.clone(), move || token.borrow().1.clone()));
        client.running().await.unwrap();
        now.replace((format!("{}/quart/", two.url), Some("new-key".into())));
        client.running().await.unwrap();
        assert_eq!(one.requests().len(), 1);
        assert_eq!(one.requests()[0].header("authorization"), None);
        assert_eq!(two.requests()[0].path, "/quart/api/v1/entries/running");
        assert_eq!(two.requests()[0].header("authorization"), Some("Bearer new-key"));
    });
}

#[test]
fn it_uses_the_right_paths_and_methods() {
    run(async {
        let server = TestServer::start(|r| match (r.method.as_str(), r.path.as_str()) {
            ("GET", "/api/v1/me") => json(200, me()),
            (_, "/api/v1/me/summary") => json(
                200,
                value!({ "today": { "workDay": "2026-11-08", "workedSeconds": 60, "activity": null }, "week": { "workedSeconds": 60 } }),
            ),
            ("DELETE", _) => json(200, value!({ "removedSeconds": 600, "entries": [], "deletedEntryIds": [], "runningEntryId": null })),
            (_, path) if path.starts_with("/api/v1/entries/") => json(200, entry()),
            (_, "/api/v1/blocks") => json(200, value!({ "accepted": 1, "rejected": [] })),
            (_, "/api/v1/screenshots/upload-url") => {
                json(200, value!({ "upload": { "url": "https://s/f", "headers": {} }, "thumbUpload": { "url": "https://s/t", "headers": {} } }))
            }
            ("POST", "/api/v1/screenshots") => json(
                201,
                value!({ "id": ID, "blockStart": "2026-11-08T09:10:00.000Z", "takenAt": "2026-11-08T09:12:00.000Z", "blurred": true, "thumbUrl": "https://s/t", "deletable": false }),
            ),
            _ => json(200, value!([])),
        })
        .await;
        let c = client(&server.url, Some("tok"));
        assert_eq!(c.me().await.unwrap().user.name, "Sara");
        assert_eq!(c.own_summary().await.unwrap().today.worked_seconds, 60);
        assert_eq!(c.upsert_entry(ID, &upsert()).await.unwrap().id, ID);
        assert_eq!(c.get_entry(ID).await.unwrap().ended_at, None);
        assert_eq!(c.upload_blocks(&[block()]).await.unwrap().accepted, 1);
        let (block_start, taken_at) = ("2026-11-08T09:10:00.000Z".to_owned(), "2026-11-08T09:12:00.000Z".to_owned());
        c.request_screenshot_upload(&ScreenshotUploadRequest {
            screenshot_id: ID.into(),
            block_start: block_start.clone(),
            taken_at: taken_at.clone(),
            bytes: 9,
            thumb_bytes: 5,
            blurred: true,
        })
        .await
        .unwrap();
        c.register_screenshot(&ScreenshotRegisterRequest { screenshot_id: ID.into(), block_start, taken_at, blurred: true })
            .await
            .unwrap();
        assert_eq!(c.list_screenshots("2026-11-08").await.unwrap(), []);
        assert_eq!(c.delete_screenshot(ID).await.unwrap().removed_seconds, 600);

        let requests = server.requests();
        let calls: Vec<String> = requests.iter().map(|r| format!("{} {}", r.method, r.path)).collect();
        assert_eq!(
            calls,
            [
                "GET /api/v1/me".to_owned(),
                "GET /api/v1/me/summary".into(),
                format!("PUT /api/v1/entries/{ID}"),
                format!("GET /api/v1/entries/{ID}"),
                "POST /api/v1/blocks".into(),
                "POST /api/v1/screenshots/upload-url".into(),
                "POST /api/v1/screenshots".into(),
                "GET /api/v1/screenshots?day=2026-11-08".into(),
                format!("DELETE /api/v1/screenshots/{ID}"),
            ]
        );
        assert!(requests.iter().all(|r| r.header("authorization") == Some("Bearer tok")));
        assert_eq!(requests[2].header("content-type"), Some("application/json"));
        assert_eq!(
            requests[2].json(),
            value!({ "projectId": P1, "taskId": null, "startedAt": "2026-11-08T09:00:00.000Z", "endedAt": null, "source": "desktop" })
        );
        // The app's name is sent trimmed, as the contract's check gives it.
        assert_eq!(requests[4].json()["blocks"][0]["apps"], value!([{ "kind": "app", "name": "Code", "seconds": 600 }]));
        assert_eq!(
            requests[5].json(),
            value!({ "screenshotId": ID, "blockStart": "2026-11-08T09:10:00.000Z", "takenAt": "2026-11-08T09:12:00.000Z", "bytes": 9, "thumbBytes": 5, "blurred": true })
        );
        assert_eq!(
            requests[6].json(),
            value!({ "screenshotId": ID, "blockStart": "2026-11-08T09:10:00.000Z", "takenAt": "2026-11-08T09:12:00.000Z", "blurred": true })
        );
    });
}

#[test]
fn an_error_body_gives_its_status_and_code() {
    run(async {
        let server = TestServer::start(|_| json(403, value!({ "error": "company_read_only" }))).await;
        let refused = client(&server.url, Some("tok")).me().await.unwrap_err();
        assert_eq!(refused, ClientError::api(403, "company_read_only"));
    });
}

#[test]
fn an_error_status_without_a_code_is_unknown() {
    run(async {
        for body in ["<html>Forbidden</html>", "", "{}", "[]", r#"{"error":7}"#] {
            let server = TestServer::start(move |_| answer(403, "text/html", body)).await;
            assert_eq!(client(&server.url, Some("tok")).me().await.unwrap_err(), ClientError::api(403, "unknown"), "{body}");
        }
    });
}

/// It would sign the person out: Quart's own always says why, a proxy's page doesn't.
#[test]
fn a_401_without_a_code_is_a_network_error() {
    run(async {
        for body in ["<html>Log in to the proxy</html>", "", "{}", r#"{"error":7}"#] {
            let server = TestServer::start(move |_| answer(401, "text/html", body)).await;
            assert!(client(&server.url, Some("tok")).me().await.unwrap_err().is_network(), "{body}");
        }
    });
}

#[test]
fn a_success_that_is_not_quarts_is_a_network_error() {
    run(async {
        for body in ["<html>Welcome to the hotel</html>", "", "null", "{}", "7", r#"{"ok":true}"#] {
            let server = TestServer::start(move |_| answer(200, "text/html", body)).await;
            let c = client(&server.url, Some("tok"));
            assert_eq!(c.me().await.unwrap_err(), unexpected(), "{body}");
            assert_eq!(c.own_summary().await.unwrap_err(), unexpected(), "{body}");
            assert_eq!(c.running().await.unwrap_err(), unexpected(), "{body}");
            assert_eq!(c.get_entry(ID).await.unwrap_err(), unexpected(), "{body}");
            assert_eq!(c.upsert_entry(ID, &upsert()).await.unwrap_err(), unexpected(), "{body}");
            assert_eq!(c.upload_blocks(&[block()]).await.unwrap_err(), unexpected(), "{body}");
            assert_eq!(c.list_screenshots("2026-11-08").await.unwrap_err(), unexpected(), "{body}");
            assert_eq!(c.device_code(&grant()).await.unwrap_err(), unexpected(), "{body}");
        }
    });
}

#[test]
fn an_answer_missing_the_field_that_carries_its_meaning_is_not_an_answer() {
    run(async {
        // Read as it stands, each would say "it runs", "nothing runs" or "every block was stored".
        let server = TestServer::start(|r| match r.path.as_str() {
            "/api/v1/blocks" => json(200, value!({ "accepted": 1 })),
            "/api/v1/entries/running" => json(200, value!({ "running": false })),
            _ => {
                let mut cut = entry();
                cut.as_object_mut().unwrap().remove("endedAt");
                json(200, cut)
            }
        })
        .await;
        let c = client(&server.url, Some("tok"));
        assert_eq!(c.upload_blocks(&[block()]).await.unwrap_err(), unexpected());
        assert_eq!(c.running().await.unwrap_err(), unexpected());
        assert_eq!(c.upsert_entry(ID, &upsert()).await.unwrap_err(), unexpected());
    });
}

#[test]
fn a_redirect_is_never_followed() {
    run(async {
        let elsewhere = TestServer::start(|_| json(200, value!({ "entry": null }))).await;
        for status in [301, 302, 303, 307, 308] {
            let to = format!("{}/login", elsewhere.url);
            let server =
                TestServer::start(move |_| Reply::Bytes(head(status, &[("location", &to), ("content-length", "0")]))).await;
            let c = client(&server.url, Some("tok"));
            assert_eq!(c.running().await.unwrap_err(), unexpected());
            assert_eq!(c.ping().await.unwrap_err(), unexpected());
            let link = SignedUpload { url: format!("{}/x", server.url), headers: BTreeMap::new() };
            assert_eq!(c.put_object(&link, vec![1]).await.unwrap_err(), unexpected());
        }
        assert!(elsewhere.requests().is_empty());
    });
}

#[test]
fn a_network_failure_is_a_network_error() {
    run(async {
        assert_eq!(client(&dead_address().await, Some("tok")).me().await.unwrap_err(), network_failed());
        // Cut before a word, and cut in the middle of an answer, even a refusal.
        for bytes in [Vec::new(), head(200, &[("content-length", "500")]), head(401, &[("content-length", "500")])] {
            let server = TestServer::start(move |_| Reply::Bytes(bytes.clone())).await;
            assert_eq!(client(&server.url, Some("tok")).me().await.unwrap_err(), network_failed());
        }
        assert_eq!(client("not an address", Some("tok")).me().await.unwrap_err(), network_failed());
    });
}

#[test]
fn a_timeout_is_a_network_error_even_in_the_middle_of_the_body() {
    run(async {
        for bytes in [Vec::new(), head(200, &[("content-length", "500")])] {
            let server = TestServer::start(move |_| Reply::Stall(bytes.clone())).await;
            let url = server.url.clone();
            let mut options = ClientOptions::new(move || url.clone(), || None);
            options.timeout = Duration::from_millis(50);
            options.upload_timeout = Duration::from_millis(60);
            let c = QuartClient::new(options);
            assert_eq!(c.me().await.unwrap_err(), ClientError::network("Request timed out after 50 ms"));
        }
        let server = TestServer::start(|_| Reply::Stall(Vec::new())).await;
        let mut options = ClientOptions::new(String::new, || None);
        options.upload_timeout = Duration::from_millis(60);
        let link = SignedUpload { url: server.url.clone(), headers: BTreeMap::new() };
        let late = QuartClient::new(options).put_object(&link, vec![1]).await.unwrap_err();
        assert_eq!(late, ClientError::network("Request timed out after 60 ms"));
    });
}

#[test]
fn an_invalid_request_is_never_sent() {
    run(async {
        let server = TestServer::start(|_| json(200, value!({}))).await;
        let c = client(&server.url, Some("tok"));
        let bad = EntryUpsert { project_id: "nope".into(), started_at: "x".into(), ..upsert() };
        assert_eq!(c.upsert_entry(ID, &bad).await.unwrap_err(), ClientError::Validation("Invalid entry".into()));
        for id in ["", "nope", "../me"] {
            let invalid = ClientError::Validation("Invalid entry id".into());
            assert_eq!(c.upsert_entry(id, &upsert()).await.unwrap_err(), invalid);
            assert_eq!(c.get_entry(id).await.unwrap_err(), invalid);
            assert_eq!(c.delete_screenshot(id).await.unwrap_err(), ClientError::Validation("Invalid screenshot id".into()));
        }
        let twice = c.upload_blocks(&[block(), block()]).await.unwrap_err();
        assert_eq!(twice, ClientError::Validation("Invalid blocks".into()));
        assert!(server.requests().is_empty());
    });
}

#[test]
fn put_object_sends_the_signed_headers_and_never_the_device_key() {
    run(async {
        let store = TestServer::start(|r| match r.path.as_str() {
            "/ok" => Reply::Bytes(head(200, &[("content-length", "0")])),
            _ => answer(403, "text/plain", "no"),
        })
        .await;
        let c = client("http://quart.invalid", Some("tok"));
        let headers = BTreeMap::from([("content-type".to_owned(), "image/webp".to_owned())]);
        c.put_object(&SignedUpload { url: format!("{}/ok", store.url), headers }, vec![1, 2]).await.unwrap();
        let sent = &store.requests()[0];
        assert_eq!((sent.method.as_str(), sent.body.as_slice()), ("PUT", [1, 2].as_slice()));
        assert_eq!(sent.header("content-type"), Some("image/webp"));
        assert_eq!(sent.header("authorization"), None);

        let link = SignedUpload { url: format!("{}/refused", store.url), headers: BTreeMap::new() };
        assert_eq!(c.put_object(&link, vec![1]).await.unwrap_err(), ClientError::api(403, "upload_failed"));
    });
}

/// The link comes from the server, whose file store may be set up without https.
#[test]
fn a_screenshot_never_leaves_over_plain_http() {
    run(async {
        // This computer too, but not under a name the app knows as such.
        let store = tokio::net::TcpListener::bind("127.0.0.2:0").await.unwrap();
        let c = client("http://quart.invalid", Some("tok"));
        for url in [format!("http://{}/x", store.local_addr().unwrap()), "ftp://store.example/x".into(), "nowhere".into()] {
            let link = SignedUpload { url, headers: BTreeMap::new() };
            let refused = c.put_object(&link, vec![1]).await.unwrap_err();
            assert_eq!(refused, ClientError::Validation("Invalid upload link".into()));
        }
        let nobody = tokio::time::timeout(Duration::from_millis(50), store.accept()).await;
        assert!(nobody.is_err(), "something was sent");
    });
}

#[test]
fn an_answer_far_larger_than_any_of_quarts_is_given_up() {
    run(async {
        // One that says its length, whose body never comes, and one that never ends.
        let declared = head(200, &[("content-type", "application/json"), ("content-length", "20000000")]);
        let server = TestServer::start(move |_| Reply::Stall(declared.clone())).await;
        assert_eq!(client(&server.url, Some("tok")).me().await.unwrap_err(), unexpected());
        server.connections_over(1).await;
        let server = TestServer::start(|_| Reply::Endless(head(200, &[("content-type", "application/json")]))).await;
        assert_eq!(client(&server.url, Some("tok")).me().await.unwrap_err(), unexpected());
        server.connections_over(1).await;
    });
}

#[test]
fn no_error_names_a_link_or_a_key() {
    run(async {
        let c = client(&dead_address().await, Some("the-device-key"));
        let link = SignedUpload { url: format!("{}/x?signature=s3cret", dead_address().await), headers: BTreeMap::new() };
        let unnamed = SignedUpload { url: "nowhere?signature=s3cret".into(), headers: BTreeMap::new() };
        for error in [
            c.put_object(&link, vec![1]).await.unwrap_err(),
            c.put_object(&unnamed, vec![1]).await.unwrap_err(),
            c.me().await.unwrap_err(),
            client("http://127.0.0.1:1", Some("the-device-key\n")).me().await.unwrap_err(),
        ] {
            let text = format!("{error} {error:?}");
            assert!(!text.contains("s3cret") && !text.contains("the-device-key"), "{text}");
        }
    });
}

#[test]
fn heartbeat_posts_the_platform_and_ignores_the_answer() {
    run(async {
        let server = TestServer::start(|_| answer(200, "text/plain", "fine")).await;
        client(&server.url, Some("tok")).heartbeat(Platform::Windows).await.unwrap();
        let sent = &server.requests()[0];
        assert_eq!((sent.method.as_str(), sent.path.as_str()), ("POST", "/api/v1/heartbeat"));
        assert_eq!(sent.json(), value!({ "platform": "windows" }));

        let server = TestServer::start(|_| json(401, value!({ "error": "unauthorized" }))).await;
        let refused = client(&server.url, Some("tok")).heartbeat(Platform::Windows).await.unwrap_err();
        assert_eq!(refused, ClientError::api(401, "unauthorized"));
    });
}

#[test]
fn a_ping_only_asks_whether_quart_answers() {
    run(async {
        let quart = TestServer::start(|_| json(401, value!({ "error": "unauthorized" }))).await;
        client(&quart.url, Some("old-key")).ping().await.unwrap();
        let sent = &quart.requests()[0];
        assert_eq!((sent.method.as_str(), sent.path.as_str()), ("GET", "/api/v1/me"));
        assert_eq!(sent.header("authorization"), None);

        for (status, body) in
            [(200, "<html>Log in to the Wi-Fi</html>"), (401, "Unauthorized"), (404, "{}"), (200, r#"{"error":1}"#)]
        {
            let hotel = TestServer::start(move |_| answer(status, "text/html", body)).await;
            assert_eq!(client(&hotel.url, None).ping().await.unwrap_err(), unexpected(), "{status} {body}");
        }
        assert_eq!(client(&dead_address().await, None).ping().await.unwrap_err(), network_failed());
    });
}

/* ---------- the browser's code for a device key (in place of `deviceExchange`) ---------- */

#[test]
fn device_code_posts_the_code_without_the_device_key_and_returns_the_new_one() {
    run(async {
        let server = TestServer::start(|_| json(200, value!({ "token": "device-key", "me": me() }))).await;
        // A device key left from an earlier session is never sent along.
        let login = client(&server.url, Some("old-key")).device_code(&grant()).await.unwrap();
        assert_eq!((login.token.as_str(), login.me.user.name.as_str()), ("device-key", "Sara"));
        let sent: &Request = &server.requests()[0];
        assert_eq!((sent.method.as_str(), sent.path.as_str()), ("POST", "/api/v1/auth/device-code"));
        assert_eq!(sent.header("authorization"), None);
        assert_eq!(sent.json(), value!({ "code": grant().code, "verifier": grant().verifier }));
    });
}

#[test]
fn a_malformed_code_never_leaves_the_app() {
    run(async {
        let server = TestServer::start(|_| json(200, value!({}))).await;
        let c = client(&server.url, None);
        for bad in ["".to_owned(), "c".repeat(42), "c".repeat(44), "=".repeat(43), "é".repeat(43)] {
            for request in
                [DeviceCodeRequest { code: bad.clone(), ..grant() }, DeviceCodeRequest { verifier: bad.clone(), ..grant() }]
            {
                let refused = c.device_code(&request).await.unwrap_err();
                assert_eq!(refused, ClientError::Validation("Invalid device code request".into()));
            }
        }
        assert!(server.requests().is_empty());
    });
}

#[test]
fn device_code_gives_each_refusal_its_status_and_code() {
    run(async {
        for (status, code) in [(401, "unauthorized"), (403, "company_suspended"), (422, "validation")] {
            let server = TestServer::start(move |_| json(status, value!({ "error": code }))).await;
            assert_eq!(client(&server.url, None).device_code(&grant()).await.unwrap_err(), ClientError::api(status, code));
        }
    });
}
