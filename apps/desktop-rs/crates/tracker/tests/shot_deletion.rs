//! `Tracker: screenshot deletion` (tracker.test.ts).

mod common;

use common::*;
use quart_core::api::{ScreenshotDeleteResponse, ScreenshotDto};
use quart_core::bridge::BridgeErrorCode;
use quart_core::i18n::Locale;
use quart_core::timer_state::{Running, TimerState};

const FR_OFFLINE: &str = "Connexion nécessaire pour supprimer une capture.";

#[test]
fn a_deletion_applies_the_new_running_entry() {
    scenario(async |h| {
        let tr = h.boot().await;
        let shot = ScreenshotDto {
            id: S1.into(),
            block_start: iso("09:10:00"),
            taken_at: iso("09:15:00"),
            blurred: false,
            thumb_url: "https://store.test/t".into(),
            deletable: true,
        };
        give(&h.api.list_screenshots, vec![shot]);
        tr.start_timer(P1, None).await.unwrap();
        let e1 = running_id(&tr);
        h.work_until("09:29:30").await;
        h.until("09:31:00").await; // a quiet minute and a half: the 09:20 block still waits
        assert_eq!(h.last_block("09:20:00"), None);
        assert_eq!(tr.view().last_shot.map(|s| s.id), Some(S1.to_owned()));
        let (entries, cut) = (h.server.entries.clone(), e1.clone());
        h.api.delete_screenshot.answer(move |_| {
            // Like the server: the slot [09:10, 09:20) is cut out, E1 ends at 09:10, E9 runs from 09:20.
            let head = entry(&cut, P1, "09:00:00", Some("09:10:00"));
            let tail = entry(E9, P1, "09:20:00", None);
            entries.set(head.clone());
            entries.set(tail.clone());
            Ok(ScreenshotDeleteResponse {
                removed_seconds: 600,
                entries: vec![head, tail],
                deleted_entry_ids: Vec::new(),
                running_entry_id: Some(E9.into()),
            })
        });
        let upserts_before = h.api.upsert_entry.count();
        let blocks_before = h.sent_blocks().len();
        // A repair by the engine fetches the old entry as stored (the minute's reconcile doesn't, here).
        let get_entry_calls = h.api.get_entry.count();

        assert_eq!(tr.delete_screenshot(S1).await, Ok(()));
        assert!(h.api.delete_screenshot.calls().contains(&S1.to_owned()));
        let tail = Running { entry_id: E9.into(), project_id: P1.into(), task_id: None, started_at: iso("09:20:00") };
        assert_eq!(tr.view().timer, TimerState::Running(tail));

        h.work_until("09:32:00").await;
        tr.stop().await.unwrap();
        h.settle().await;
        // The block that waited goes to the new entry the first time: nothing for the engine to repair.
        let sent_20: Vec<_> = h
            .sent_blocks()
            .into_iter()
            .filter(|b| b.block_start == iso("09:20:00"))
            .map(|b| (b.entry_id, b.tracked_seconds))
            .collect();
        assert_eq!(sent_20, [(E9.to_owned(), 600)]);
        assert_eq!(h.api.get_entry.count(), get_entry_calls);
        let last = h.upserts().pop().unwrap();
        assert_eq!((last.id.as_str(), last.started_at, last.ended_at), (E9, iso("09:20:00"), Some(iso("09:32:00"))));
        // Nothing more was sent for the old entry or the deleted slot.
        assert!(h.upserts()[upserts_before..].iter().all(|u| u.id != e1));
        assert!(h.sent_blocks()[blocks_before..].iter().all(|b| b.entry_id != e1 && b.block_start != iso("09:10:00")));
    });
}

#[test]
fn a_deletion_drains_the_outbox_first_and_needs_a_connection() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        refuse(&h.api.upsert_entry, offline());
        tr.switch_to(P2, None).await.unwrap();
        h.settle().await;
        assert!(!tr.view().online);
        assert_eq!(tr.delete_screenshot(S1).await, failure(BridgeErrorCode::Offline, FR_OFFLINE));
        assert_eq!(h.api.delete_screenshot.count(), 0);

        // Online, but the queue can't drain (the server keeps failing): try again later.
        refuse(&h.api.upsert_entry, api_error(503, "unavailable"));
        let busy = failure(BridgeErrorCode::SyncPending, "Synchronisation en cours. Réessayez dans un instant.");
        assert_eq!(tr.delete_screenshot(S1).await, busy);
        assert_eq!(h.api.delete_screenshot.count(), 0);

        // Drained: the DELETE goes out; a network failure there is the offline error too.
        h.server.takes_entries(&h.api);
        refuse(&h.api.delete_screenshot, offline());
        tr.set_locale(Locale::En);
        let offline_in_english = failure(BridgeErrorCode::Offline, "You need to be online to delete a screenshot.");
        assert_eq!(tr.delete_screenshot(S1).await, offline_in_english);
        assert_eq!(tr.view().pending, 0);
        assert_eq!(h.api.delete_screenshot.count(), 1);
    });
}
