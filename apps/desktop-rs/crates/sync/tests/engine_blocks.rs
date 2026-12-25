//! What the sync engine does with activity blocks the server refuses
//! (`apps/desktop/test/sync-engine.test.ts`, "blocks").

mod common {
    pub mod engine;
}

use common::engine::*;
use quart_core::api::BlockRejectionCode::{BlockOutsideEntry, CompanyReadOnly, NotFound, Validation};
use quart_core::api::*;
use quart_core::errors::ClientError;
use quart_core::events::{DropReason, SyncEvent, TickResult};
use quart_core::outbox::OpPayload;
use quart_core::testing::{FakeApi, run};
use quart_core::time::iso;

use TickResult::{Backoff, Progress};

/// The next upload is answered with these rejections.
fn reject(api: &FakeApi, rejected: &[(usize, BlockRejectionCode)]) {
    let rejected: Vec<_> = rejected.iter().map(|&(index, code)| BlockRejection { index, code }).collect();
    api.upload_blocks.once(move |blocks: Vec<BlockUpload>| {
        let accepted = i64::try_from(blocks.len() - rejected.len()).unwrap();
        Ok(BlocksUploadResponse { accepted, rejected: rejected.clone() })
    });
}

fn answer_running(api: &FakeApi, entry: Option<EntryDto>) {
    api.running.once(move |()| Ok(RunningEntryResponse { entry: entry.clone() }));
}

fn answer_stored(api: &FakeApi, entry: EntryDto) {
    api.get_entry.once(move |_| Ok(entry.clone()));
}

fn dropped(reason: DropReason, count: usize) -> SyncEvent {
    SyncEvent::Dropped { reason, count }
}

fn adopted(entry: Option<EntryDto>, stale_entry: Option<EntryDto>) -> SyncEvent {
    SyncEvent::RunningAdopted { stale_entry_id: E1.into(), entry, stale_entry }
}

#[test]
fn rejected_blocks_are_dropped_and_reported() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        let blocks = vec![
            block(E1, "09:00"), // stale future-block rejection: past the retry horizon
            block(E1, "09:10"),
            block(E1, "09:20"),
            block(E2, "09:30"),
            block(E1, "09:40"),
        ];
        rig.enqueue(blocks_op("A", blocks.clone())).await;
        reject(&api, &[(0, Validation), (1, BlockOutsideEntry), (2, BlockOutsideEntry), (3, NotFound)]);
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(api.upload_blocks.calls(), [blocks]);
        assert_eq!(
            rig.events(),
            [
                dropped(DropReason::Validation, 1),
                dropped(DropReason::BlockOutsideEntry, 2),
                dropped(DropReason::NotFound, 1),
                adopted(None, None),
            ]
        );
        assert_eq!(rig.outbox.size(), 0); // settled once the answer arrived
    });
}

#[test]
fn blocks_the_split_tail_meets_are_sent_again_under_its_id_at_the_head_in_order() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.time.set(ms(&at("10:05")));
        rig.enqueue(blocks_op("A", ["09:20", "09:30", "09:40", "09:50"].map(|t| block(E1, t)).to_vec())).await;
        rig.enqueue(blocks_op("B", vec![block(E1, "10:00")])).await;
        rig.enqueue(entry_op("C", E3, from("10:04"))).await;
        // A screenshot deletion cut [09:30, 09:40) out of E1: E1 now ends at 09:30, E2 runs from 09:40.
        let (tail, stored) = (dto(E2, from("09:40")), dto(E1, until("09:30")));
        reject(&api, &[(1, BlockOutsideEntry), (2, BlockOutsideEntry), (3, BlockOutsideEntry)]);
        answer_running(&api, Some(tail.clone()));
        answer_stored(&api, stored.clone());
        assert_eq!(rig.tick().await, Progress);

        // One dropped: the cut slot's own block.
        assert_eq!(rig.events(), [dropped(DropReason::BlockOutsideEntry, 1), adopted(Some(tail), Some(stored))]);
        // The op keeps its id, and the later block of the old entry follows it to the running one.
        assert_eq!(rig.ids(), ["A", "B", "C"]);
        assert_eq!(rig.blocks(0), [pair(E2, "09:40"), pair(E2, "09:50")]);
        assert!(rig.head().due_at() <= rig.time.now());
        assert_eq!(rig.blocks(1), [pair(E2, "10:00")]);
        assert!(rig.outbox.is_entry_accepted(E2)); // the server holds the running entry

        assert_eq!(rig.tick().await, Progress);
        assert_eq!(api.upload_blocks.calls()[1].iter().map(|b| b.entry_id.as_str()).collect::<Vec<_>>(), [E2, E2]);
    });
}

#[test]
fn a_running_entry_that_is_not_the_desktops_never_takes_the_blocks() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.time.set(ms(&at("10:05")));
        rig.enqueue(blocks_op("A", vec![block(E1, "09:40"), block(E1, "09:50")])).await;
        rig.enqueue(blocks_op("B", vec![block(E1, "10:00")])).await;
        // The browser extension started a timer at 09:38, which closed E1 there.
        let other = dto(E2, EntryUpsert { source: EntrySource::Extension, ..from("09:38") });
        let stored = dto(E1, until("09:38"));
        reject(&api, &[(0, BlockOutsideEntry), (1, BlockOutsideEntry)]);
        answer_running(&api, Some(other.clone()));
        answer_stored(&api, stored.clone());
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::BlockOutsideEntry, 3), adopted(Some(other), Some(stored))]);
        assert_eq!((rig.outbox.size(), api.upload_blocks.count()), (0, 1));
    });
}

#[test]
fn another_machines_desktop_timer_never_takes_this_devices_blocks() {
    run(async {
        // Sara walked to the office PC and started there: at 09:38 (closing E1 at 09:38), or exactly
        // on a boundary (closing it there), or on the next boundary after E1 stopped, on another task
        // or from another source.
        for (office, e1_end) in [
            (from("09:38"), "09:38"),
            (from("09:40"), "09:40"),
            (EntryUpsert { task_id: Some(E3.into()), ..from("09:40") }, "09:30"),
            (EntryUpsert { source: EntrySource::Extension, ..from("09:40") }, "09:30"),
        ] {
            let api = server();
            let rig = Rig::new(api.clone()).await;
            rig.time.set(ms(&at("10:45")));
            rig.enqueue(blocks_op("A", vec![block(E1, "09:40"), block(E1, "09:50")])).await;
            rig.enqueue(blocks_op("B", vec![block(E1, "10:00")])).await;
            let (office, stored) = (dto(E2, office), dto(E1, until(e1_end)));
            reject(&api, &[(0, BlockOutsideEntry), (1, BlockOutsideEntry)]);
            answer_running(&api, Some(office.clone()));
            answer_stored(&api, stored.clone());
            assert_eq!(rig.tick().await, Progress);
            assert_eq!(rig.events(), [dropped(DropReason::BlockOutsideEntry, 3), adopted(Some(office), Some(stored))]);
            assert_eq!((rig.outbox.size(), api.upload_blocks.count()), (0, 1));
        }
    });
}

#[test]
fn a_split_tail_starts_a_whole_number_of_cut_slots_after_the_old_entry_never_none() {
    let old = dto(E1, until("09:30"));
    let tail_after = |minutes: i64| dto(E2, EntryUpsert { started_at: iso(ms(&at("09:30")) + minutes * 60_000), ..upsert() });
    // One slot cut by a deletion, two or three cut one after the other (or by an admin on the web).
    for slots in [1, 2, 3] {
        assert!(is_split_tail(&tail_after(10 * slots), &old));
    }
    // A takeover: another device's start closed the old entry right there, no gap.
    assert!(!is_split_tail(&tail_after(0), &old));
    // Not a whole number of slots, before the end, another task or source, or not running.
    assert!(!is_split_tail(&tail_after(15), &old));
    assert!(!is_split_tail(&tail_after(-10), &old));
    assert!(!is_split_tail(&EntryDto { task_id: Some(E3.into()), ..tail_after(10) }, &old));
    assert!(!is_split_tail(&EntryDto { source: EntrySource::Extension, ..tail_after(10) }, &old));
    assert!(!is_split_tail(&EntryDto { ended_at: Some(at("09:50")), ..tail_after(10) }, &old));
    assert!(!is_split_tail(&tail_after(10), &dto(E1, upsert()))); // the old entry still runs
}

#[test]
fn blocks_go_to_a_tail_two_cut_slots_later_too() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.time.set(ms(&at("10:05")));
        rig.enqueue(blocks_op("A", ["09:30", "09:40", "09:50"].map(|t| block(E1, t)).to_vec())).await;
        // Two slots, [09:30, 09:50), were cut out of E1: it ends at 09:30, its tail E2 runs from 09:50.
        let (tail, stored) = (dto(E2, from("09:50")), dto(E1, until("09:30")));
        reject(&api, &[(0, BlockOutsideEntry), (1, BlockOutsideEntry), (2, BlockOutsideEntry)]);
        answer_running(&api, Some(tail.clone()));
        answer_stored(&api, stored.clone());
        assert_eq!(rig.tick().await, Progress);
        // Two dropped: the cut slots' own blocks.
        assert_eq!(rig.events(), [dropped(DropReason::BlockOutsideEntry, 2), adopted(Some(tail), Some(stored))]);
        assert_eq!(rig.blocks(0), [pair(E2, "09:50")]);
    });
}

#[test]
fn the_old_entry_must_be_known_before_any_block_moves() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.time.set(ms(&at("10:05")));
        rig.enqueue(blocks_op("A", vec![block(E1, "09:40")])).await;
        reject(&api, &[(0, BlockOutsideEntry)]);
        answer_running(&api, Some(dto(E2, from("09:40"))));
        api.get_entry.once(|_| Err(ClientError::network("offline")));
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!(rig.events(), []);
        assert_eq!(rig.blocks(0), [pair(E1, "09:40")]);
    });
}

#[test]
fn with_no_tail_the_blocks_and_the_later_ones_past_the_stored_end_are_dropped() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.time.set(ms(&at("10:30")));
        rig.enqueue(blocks_op("A", vec![block(E1, "09:40"), block(E1, "09:50")])).await;
        rig.enqueue(blocks_op("B", vec![block(E1, "09:20"), block(E1, "10:00"), block(E2, "10:10")])).await;
        rig.enqueue(blocks_op("C", vec![block(E1, "10:20")])).await;
        // Another device started a timer at 09:35, which closed E1 there.
        let stored = dto(E1, until("09:35"));
        reject(&api, &[(0, BlockOutsideEntry), (1, BlockOutsideEntry)]);
        answer_running(&api, None);
        answer_stored(&api, stored.clone());
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(api.get_entry.calls(), [E1]);
        assert_eq!(rig.events(), [dropped(DropReason::BlockOutsideEntry, 4), adopted(None, Some(stored))]);
        assert_eq!(rig.ids(), ["B"]);
        assert_eq!(rig.blocks(0), [pair(E1, "09:20"), pair(E2, "10:10")]);
    });
}

#[test]
fn later_blocks_of_an_entry_whose_refused_blocks_all_moved_wait_for_their_own_answer() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.time.set(ms(&at("10:05")));
        rig.enqueue(blocks_op("A", vec![block(E1, "09:50")])).await;
        rig.enqueue(blocks_op("B", vec![block(E1, "09:40"), block(E1, "10:00")])).await;
        // [09:30, 09:50) was cut out of E1. B's 09:40 block has no place left, but the server says so.
        let (tail, stored) = (dto(E2, from("09:50")), dto(E1, until("09:30")));
        reject(&api, &[(0, BlockOutsideEntry)]);
        answer_running(&api, Some(tail.clone()));
        answer_stored(&api, stored.clone());
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [adopted(Some(tail), Some(stored))]);
        assert_eq!(rig.blocks(0), [pair(E2, "09:50")]);
        assert_eq!(rig.blocks(1), [pair(E1, "09:40"), pair(E2, "10:00")]);
    });
}

#[test]
fn a_block_the_running_entry_already_is_never_loops_back_to_it() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("A", vec![block(E1, "09:00")])).await;
        // Trimmed at its start: E1 still runs, now from 09:20, so the 09:00 block lies outside it.
        let trimmed = dto(E1, from("09:20"));
        reject(&api, &[(0, BlockOutsideEntry)]);
        answer_running(&api, Some(trimmed.clone()));
        answer_stored(&api, trimmed.clone());
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::BlockOutsideEntry, 1), adopted(Some(trimmed.clone()), Some(trimmed))]);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_block_starting_far_ahead_of_the_device_clock_is_dropped_on_the_first_rejection() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        // Flushed while the clock was a day ahead, then the clock was corrected.
        let ahead = block_from(E1, "2026-11-09T10:00:00.000Z".into());
        rig.enqueue(blocks_op("A", vec![ahead, block(E1, "09:50")])).await;
        rig.enqueue(entry_op("B", E2, from("09:55"))).await;
        reject(&api, &[(0, Validation)]);
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation, 1)]);
        assert_eq!(rig.ids(), ["B"]); // nothing stalls behind it
    });
}

#[test]
fn blocks_refused_company_read_only_are_dropped_like_validation_and_the_rest_was_stored() {
    run(async {
        // The seller suspended the company at 09:35 while this laptop was offline: the server keeps
        // the slots that ended by then and refuses the later ones for good.
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("A", ["09:10", "09:20", "09:30", "09:40"].map(|t| block(E1, t)).to_vec())).await;
        rig.enqueue(entry_op("B", E1, until("09:50"))).await;
        reject(&api, &[(2, CompanyReadOnly), (3, CompanyReadOnly)]);
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation, 2)]);
        // Not retried, and not a pause: the queued stop goes next.
        assert_eq!(rig.ids(), ["B"]);
        assert_eq!(api.running.count(), 0);
    });
}

#[test]
fn a_code_this_build_does_not_know_drops_the_block_as_validation() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("A", vec![block(E1, "09:50")])).await;
        // The index past the end is no block of ours.
        api.upload_blocks.once(|_| {
            let rejected = vec![
                BlockRejection { index: 0, code: BlockRejectionCode::Unknown },
                BlockRejection { index: 7, code: BlockOutsideEntry },
            ];
            Ok(BlocksUploadResponse { accepted: 0, rejected })
        });
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation, 1)]);
        assert_eq!((rig.outbox.size(), api.running.count()), (0, 0));
    });
}

#[test]
fn blocks_rejected_as_in_the_future_are_kept_and_retried_until_the_horizon() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("A", vec![block(E1, "09:40"), block(E1, "09:50")])).await;
        reject(&api, &[(1, Validation)]);
        reject(&api, &[(0, Validation)]);
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!(rig.blocks(0), [pair(E1, "09:50")]);
        let head = rig.head();
        assert_eq!((head.id.as_str(), head.attempts, head.due_at()), ("A", 1, rig.time.now() + 1000));
        assert_eq!(rig.events(), []);

        // 30 minutes after its start the device clock can't be "just ahead" any more: drop it.
        rig.time.set(ms(&at("10:20")));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation, 1)]);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn not_found_blocks_wait_behind_their_entry_if_it_is_still_queued() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("A", vec![block(E1, "09:40"), block(E2, "09:50")])).await;
        rig.enqueue(entry_op("B", E2, from("09:45"))).await;
        rig.enqueue(blocks_op("C", vec![block(E2, "10:00")])).await;
        reject(&api, &[(1, NotFound)]);
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), []);
        let list = rig.outbox.list();
        assert_eq!(list.len(), 3);
        assert_eq!(list[0].id, "B");
        assert!(matches!(list[0].payload, OpPayload::Entry { .. }));
        assert_eq!(rig.blocks(1), [pair(E2, "09:50")]);
        assert!(list[1].id.len() == 36 && list[1].due_at() == 0); // a new op, due at once
        assert_eq!(list[2].id, "C");
    });
}

#[test]
fn not_found_blocks_go_behind_the_first_op_of_their_entry_only() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        // The server says ids in lower case, whatever was sent.
        let shouted = "ABCDEF01-0000-4000-8000-000000000000";
        rig.enqueue(blocks_op("A", vec![block(shouted, "09:40"), block(&shouted.to_lowercase(), "09:50")])).await;
        rig.enqueue(entry_op("start", &shouted.to_lowercase(), upsert())).await;
        rig.enqueue(entry_op("stop", shouted, until("10:00"))).await;
        reject(&api, &[(0, NotFound), (1, NotFound)]);
        assert_eq!(rig.tick().await, Progress);
        let ids = rig.ids();
        assert_eq!((ids.len(), ids[0].as_str(), ids[2].as_str()), (3, "start", "stop"));
        assert_eq!(rig.blocks(1), [pair(shouted, "09:40"), pair(&shouted.to_lowercase(), "09:50")]);
        assert_eq!(rig.events(), []);
    });
}

#[test]
fn a_whole_request_422_drops_every_block_as_validation() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("A", vec![block(E1, "09:40"), block(E1, "09:50")])).await;
        api.upload_blocks.once(|_| Err(ClientError::api(422, "validation")));
        assert_eq!(rig.tick().await, Progress);
        assert_eq!(rig.events(), [dropped(DropReason::Validation, 2)]);
        assert_eq!(rig.outbox.size(), 0);
    });
}

#[test]
fn a_lost_recovery_request_sends_the_whole_op_again_later() {
    run(async {
        let api = server();
        let rig = Rig::new(api.clone()).await;
        rig.enqueue(blocks_op("A", vec![block(E1, "09:40")])).await;
        reject(&api, &[(0, BlockOutsideEntry)]);
        api.running.once(|()| Err(ClientError::api(502, "unknown")));
        assert_eq!(rig.tick().await, Backoff);
        assert_eq!(rig.events(), []);
        assert_eq!(rig.blocks(0).len(), 1);
    });
}
