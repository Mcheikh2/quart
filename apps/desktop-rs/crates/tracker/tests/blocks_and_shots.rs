//! `Tracker: blocks and screenshots` (tracker.test.ts).

mod common;

use common::*;
use quart_core::api::{UsageKind, check_block};
use quart_core::time::iso as instant;
use serde_json::json;

#[test]
fn a_block_is_flushed_at_each_ten_minute_boundary_and_on_stop() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, Some(K1)).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:25:00").await;
        tr.stop().await.unwrap();
        h.settle().await;

        assert!(h.first_upload_at("09:00:00").unwrap() <= at("09:10:02"));
        assert!(h.first_upload_at("09:10:00").unwrap() <= at("09:20:02"));
        assert_eq!(h.first_upload_at("09:20:00"), Some(at("09:25:00")));
        let blocks = h.last_blocks();
        let sizes: Vec<_> = blocks.iter().map(|b| (b.block_start.clone(), b.tracked_seconds)).collect();
        assert_eq!(sizes, [(iso("09:00:00"), 600), (iso("09:10:00"), 600), (iso("09:20:00"), 300)]);
        for b in &blocks {
            assert_eq!(check_block(b), Ok(()));
            assert_eq!(b.entry_id, e1);
            assert!(b.active_seconds > 250);
            assert_eq!((b.apps[0].kind, b.apps[0].name.as_str()), (UsageKind::App, "Code"));
            assert_eq!(b.apps[0].title, None);
        }
        assert_eq!(tr.view().pending, 0);
    });
}

#[test]
fn shots_are_captured_only_while_tracking_at_planned_times() {
    scenario(async |h| {
        let tr = h.boot().await;
        h.until("09:02:00").await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:12:00").await;
        tr.stop().await.unwrap();
        h.until("09:17:00").await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:27:00").await;
        tr.stop().await.unwrap();
        h.settle().await;

        // rand() = 0.5 plans one shot 5 minutes into each block.
        assert_eq!(*h.capture_calls.borrow(), [at("09:05:00"), at("09:25:00")]);
        let calls = h.server.shot_calls.borrow();
        let asked: Vec<_> = calls.iter().map(|c| (c.request.block_start.clone(), c.request.taken_at.clone())).collect();
        assert_eq!(asked, [(iso("09:00:00"), iso("09:05:00")), (iso("09:20:00"), iso("09:25:00"))]);
        let blurred: Vec<_> = h.api.register_screenshot.calls().iter().map(|r| r.blurred).collect();
        assert_eq!(blurred, [false, false]);
        // Uploaded files are removed from pending-shots.
        assert!(h.shot_files().is_empty());
    });
}

#[test]
fn an_uploaded_screenshot_is_removed_even_when_its_file_is_held_for_a_moment() {
    scenario(async |h| {
        let tr = h.boot().await;
        h.disk.busy_shot_deletes.set(2);
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:06:00").await;
        assert_eq!(h.api.register_screenshot.count(), 1);
        assert_eq!(h.disk.busy_shot_deletes.get(), 0);
        assert!(h.shot_files().is_empty());
    });
}

#[test]
fn at_launch_screenshot_files_no_queued_op_refers_to_are_deleted() {
    scenario(async |h| {
        let shots = h.dir.join("pending-shots");
        std::fs::create_dir_all(&shots).unwrap();
        for name in ["orphan.webp", "orphan-thumb.webp", "queued.webp", "queued-thumb.webp", "aside.webp", "aside-thumb.webp"] {
            std::fs::write(shots.join(name), "webp").unwrap();
        }
        let queue = |id: &str, name: &str| {
            json!({ "version": 1, "acceptedEntryIds": [], "ops": [{
                "id": id,
                "kind": "screenshot",
                "screenshotId": S1,
                "blockStart": iso("08:50:00"),
                "takenAt": iso("08:55:00"),
                "blurred": false,
                "fullPath": shots.join(format!("{name}.webp")),
                "thumbPath": shots.join(format!("{name}-thumb.webp")),
                "attempts": 0,
                "nextAttemptAt": instant(0),
            }] })
        };
        h.write_json("outbox.json", &queue("op-1", "queued"));
        h.write_json(&format!("outbox.prev-{U2}-2026-11-08T17-00-00-000Z.json"), &queue("op-2", "aside"));
        h.start().await;
        // The queued ones and the set-aside ones stay.
        assert_eq!(h.shot_files(), ["aside-thumb.webp", "aside.webp", "queued-thumb.webp", "queued.webp"]);
    });
}
