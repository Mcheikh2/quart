//! How the sync engine sends a screenshot (`apps/desktop/test/sync-engine.test.ts`, "screenshots").

mod common {
    pub mod engine;
}

use std::io;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use common::engine::*;
use quart_core::api::*;
use quart_core::errors::ClientError;
use quart_core::events::{DropReason, SyncEvent, TickResult};
use quart_core::outbox::{OutboxOp, ShotOp};
use quart_core::testing::{FakeApi, FsAnswer, FsCall, run};

use TickResult::{Backoff, Paused, Progress};

const S1: &str = "55555555-5555-4555-8555-555555555555";
const TAKEN_AT: &str = "2026-11-08T09:53:21.000Z";

fn full_path() -> PathBuf {
    Path::new(DIR).join("full.webp")
}

fn thumb_path() -> PathBuf {
    Path::new(DIR).join("thumb.webp")
}

/// A screenshot waits, with its two files.
async fn with_shot(api: &Rc<FakeApi>) -> Rig {
    let rig = Rig::new(api.clone()).await;
    rig.fs.put(full_path(), "FULL-WEBP");
    rig.fs.put(thumb_path(), "THUMB");
    let shot = ShotOp {
        screenshot_id: S1.into(),
        block_start: at("09:50"),
        taken_at: TAKEN_AT.into(),
        blurred: true,
        full_path: full_path(),
        thumb_path: thumb_path(),
    };
    rig.enqueue(OutboxOp::screenshot(shot)).await;
    rig
}

fn files(rig: &Rig) -> Vec<String> {
    rig.fs.names(DIR)
}

fn dropped(reason: DropReason) -> SyncEvent {
    SyncEvent::Dropped { reason, count: 1 }
}

#[test]
fn both_files_are_uploaded_then_registered_then_deleted_here() {
    run(async {
        let api = server();
        let rig = with_shot(&api).await;
        assert_eq!(rig.tick().await, Progress);
        // The server checks blurring before it hands out links.
        let request = ScreenshotUploadRequest {
            screenshot_id: S1.into(),
            block_start: at("09:50"),
            taken_at: TAKEN_AT.into(),
            bytes: 9,
            thumb_bytes: 5,
            blurred: true,
        };
        assert_eq!(api.request_screenshot_upload.calls(), [request]);
        let puts = api.put_object.calls();
        let headers = [("content-type".to_owned(), "image/webp".to_owned())].into();
        assert!(puts.iter().all(|(to, _)| to.headers == headers));
        let sent: Vec<(&str, &[u8])> = puts.iter().map(|(to, bytes)| (to.url.as_str(), bytes.as_slice())).collect();
        assert_eq!(sent, [("https://store.test/full", b"FULL-WEBP".as_slice()), ("https://store.test/thumb", b"THUMB")]);
        let registration = ScreenshotRegisterRequest {
            screenshot_id: S1.into(),
            block_start: at("09:50"),
            taken_at: TAKEN_AT.into(),
            blurred: true,
        };
        assert_eq!(api.register_screenshot.calls(), [registration]);
        assert_eq!(files(&rig), ["outbox.json"]);
        assert_eq!((rig.outbox.size(), rig.events()), (0, vec![]));
    });
}

#[test]
fn screenshot_registered_skips_the_uploads_and_registers_again() {
    run(async {
        let api = server();
        let rig = with_shot(&api).await;
        api.request_screenshot_upload.once(|_| Err(ClientError::api(409, "screenshot_registered")));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!((api.put_object.count(), api.register_screenshot.count()), (0, 1));
        assert_eq!(files(&rig), ["outbox.json"]);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_screenshot_over_the_limit_or_turned_off_is_dropped_with_its_files() {
    run(async {
        for (status, code, reason) in [
            (409, "screenshot_limit", DropReason::ScreenshotLimit),
            (403, "screenshots_disabled", DropReason::ScreenshotsDisabled),
        ] {
            let api = server();
            let rig = with_shot(&api).await;
            api.request_screenshot_upload.once(move |_| Err(ClientError::api(status, code)));
            assert_eq!(rig.tick().await, Progress);
            assert_eq!(rig.events(), [dropped(reason)]);
            assert_eq!(files(&rig), ["outbox.json"]);
            assert_eq!(rig.outbox.size(), 0);
        }
    });
}

#[test]
fn files_already_gone_are_registered_again() {
    run(async {
        // Deleted before a crash lost the ack.
        let api = server();
        let rig = with_shot(&api).await;
        rig.fs.delete(full_path());
        rig.fs.delete(thumb_path());
        assert_eq!(rig.tick().await, Progress);
        assert_eq!((api.request_screenshot_upload.count(), api.register_screenshot.count()), (0, 1));
        assert_eq!((rig.outbox.size(), rig.events()), (0, vec![]));
    });
}

#[test]
fn files_gone_and_never_uploaded_are_refused_and_the_op_is_dropped() {
    run(async {
        for gone in [full_path(), thumb_path()] {
            let api = server();
            let rig = with_shot(&api).await;
            rig.fs.delete(gone);
            api.register_screenshot.once(|_| Err(ClientError::api(422, "validation")));
            assert_eq!(rig.tick().await, Progress);
            assert_eq!(rig.events(), [dropped(DropReason::Validation)]);
            assert_eq!(files(&rig), ["outbox.json"]); // the orphan file goes too
        }
    });
}

#[test]
fn files_that_cannot_be_read_now_wait_for_a_retry() {
    run(async {
        let api = server();
        let rig = with_shot(&api).await;
        rig.fs.intercept(|call| match call {
            FsCall::Read(path) if path == thumb_path() => FsAnswer::Fail(io::ErrorKind::PermissionDenied.into()),
            _ => FsAnswer::Go,
        });
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!((api.request_screenshot_upload.count(), api.register_screenshot.count()), (0, 0));
        assert_eq!((files(&rig).len(), rig.head().attempts), (3, 1));
    });
}

#[test]
fn a_file_that_cannot_be_deleted_does_not_hold_the_op() {
    run(async {
        let api = server();
        let rig = with_shot(&api).await;
        rig.fs.intercept(|call| match call {
            FsCall::Remove(path) if path == full_path() => FsAnswer::Fail(io::Error::other("locked")),
            _ => FsAnswer::Go,
        });
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(files(&rig), ["full.webp", "outbox.json"]);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_storage_failure_backs_off_or_drops_and_is_never_read_as_our_own_401() {
    run(async {
        let api = server();
        let rig = with_shot(&api).await;
        api.put_object.once(|_| Err(ClientError::api(503, "upload_failed")));
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!(files(&rig).len(), 3);
        rig.wait_for_retry();
        // The storage's 401 is about the signed link, not our session: no sign-out, no pause.
        api.put_object.once(|_| Err(ClientError::api(401, "upload_failed")));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation)]);
        assert_eq!(files(&rig), ["outbox.json"]);
        assert_eq!(api.register_screenshot.count(), 0);
    });
}

/// Hours wait behind it: a link that will never do must not hold them.
#[test]
fn a_link_the_app_refuses_drops_the_screenshot_and_not_what_waits_behind_it() {
    run(async {
        let api = server();
        let rig = with_shot(&api).await;
        api.put_object.answer(|_| Err(ClientError::Validation("Invalid upload link".into())));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation)]);
        assert_eq!((rig.outbox.size(), files(&rig)), (0, vec!["outbox.json".to_owned()]));
    });
}

#[test]
fn an_unexpected_answer_to_register_keeps_the_files_and_retries() {
    run(async {
        let api = server();
        let rig = with_shot(&api).await;
        api.register_screenshot.once(|_| Err(ClientError::network("Unexpected answer from the server")));
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!((files(&rig).len(), rig.outbox.size()), (3, 1));
    });
}

#[test]
fn company_read_only_keeps_the_files_for_later() {
    run(async {
        let api = server();
        let rig = with_shot(&api).await;
        api.register_screenshot.once(|_| Err(ClientError::api(403, "company_read_only")));
        assert_eq!(rig.tick().await, Paused);
        assert_eq!(rig.events(), [SyncEvent::CompanyReadOnly]);
        assert_eq!((files(&rig).len(), rig.outbox.size()), (3, 1));
    });
}
