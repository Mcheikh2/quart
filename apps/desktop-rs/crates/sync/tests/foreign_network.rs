//! A network that answers in Quart's place (a hotel's sign-in page): nothing is dropped, nobody is
//! signed out, and everything goes out once the way is clear. The real client and engine together.

mod common;
#[path = "common/engine.rs"]
mod rig;

use std::cell::RefCell;
use std::path::Path;
use std::rc::Rc;

use common::{Reply, TestServer, answer, head, json};
use quart_core::events::TickResult;
use quart_core::outbox::{OutboxOp, ShotOp};
use quart_core::testing::run;
use quart_sync::{ClientOptions, QuartClient};
use rig::*;

type Page = Box<dyn Fn() -> Reply>;

fn pages() -> Vec<(&'static str, Page)> {
    vec![
        ("a page", Box::new(|| answer(200, "text/html", "<html>Log in to the Wi-Fi</html>"))),
        ("an empty page", Box::new(|| answer(200, "text/html", ""))),
        ("other JSON", Box::new(|| json(200, serde_json::json!({})))),
        ("a list", Box::new(|| json(200, serde_json::json!([])))),
        (
            "a redirect",
            Box::new(|| Reply::Bytes(head(302, &[("location", "http://127.0.0.1:1/login"), ("content-length", "0")]))),
        ),
        ("a proxy's sign-in", Box::new(|| answer(401, "text/html", "<html>Who are you?</html>"))),
        ("a refusal", Box::new(|| answer(403, "text/html", "<html>Forbidden</html>"))),
        ("a missing page", Box::new(|| answer(404, "text/html", "<html>Not found</html>"))),
        ("a network sign-in", Box::new(|| answer(511, "text/html", "<html>Log in</html>"))),
        ("a cut connection", Box::new(|| Reply::Bytes(head(200, &[("content-length", "900")])))),
    ]
}

#[test]
fn nothing_is_dropped_and_nobody_is_signed_out() {
    run(async {
        for (name, page) in pages() {
            let hotel = Rc::new(RefCell::new(Some(page)));
            let answering = hotel.clone();
            let server = TestServer::start(move |r| match (&*answering.borrow(), r.path.as_str()) {
                (Some(page), _) => page(),
                (None, "/api/v1/blocks") => json(200, serde_json::json!({ "accepted": 1, "rejected": [] })),
                (None, "/api/v1/screenshots") => {
                    let mut shot = r.json();
                    let more = serde_json::json!({ "id": E3, "thumbUrl": "https://s/t", "deletable": false });
                    shot.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
                    json(200, shot)
                }
                (None, path) => {
                    let mut entry = r.json();
                    entry["id"] = path.rsplit('/').next().into();
                    json(200, entry)
                }
            })
            .await;
            let url = server.url.clone();
            let client = QuartClient::new(ClientOptions::new(move || url.clone(), || Some("key".into())));
            let rig = Rig::new(Rc::new(client)).await;

            // Each kind of op at the head in turn. The screenshot's files are gone: it only registers.
            let missing = |file: &str| Path::new(DIR).join(file);
            let shot = ShotOp {
                screenshot_id: E3.into(),
                block_start: at("09:50"),
                taken_at: at("09:53"),
                blurred: false,
                full_path: missing("full.webp"),
                thumb_path: missing("thumb.webp"),
            };
            let kinds = [
                entry_op("a", E1, until("09:50")),
                blocks_op("a", vec![block(E1, "09:40")]),
                OutboxOp { id: "a".into(), ..OutboxOp::screenshot(shot) },
            ];
            for op in kinds {
                rig.enqueue(op).await;
                for attempt in 1..=2 {
                    assert_eq!(rig.tick().await, TickResult::Backoff, "{name}");
                    assert_eq!((rig.ids(), rig.head().attempts), (vec!["a".to_owned()], attempt), "{name}");
                    rig.wait_for_retry();
                }
                // The person logs in to the Wi-Fi.
                let page = hotel.borrow_mut().take();
                assert_eq!(rig.tick().await, TickResult::Progress, "{name}");
                assert_eq!((rig.events(), rig.outbox.size()), (vec![], 0), "{name}");
                hotel.replace(page);
            }
        }
    });
}
