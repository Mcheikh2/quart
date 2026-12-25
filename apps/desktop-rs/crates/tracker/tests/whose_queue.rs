//! Several people on one computer: what one of them did is never sent under another one's key,
//! whatever cuts the app short and whatever file is lost. The TypeScript app has none of these tests.

mod common;

use std::rc::Rc;
use std::time::Duration;

use common::*;
use quart_core::api::RunningEntryResponse;
use quart_core::bridge::{BridgeErrorCode, NoticeKind};
use quart_core::testing::{FsAnswer, Gate};
use serde_json::json;

const MOVED: Line = Line::Holding("previous queue was moved");

/// No network at all.
fn cut_off(h: &Harness) {
    refuse(&h.api.me, offline());
    refuse(&h.api.running, offline());
    refuse(&h.api.own_summary, offline());
    refuse(&h.api.heartbeat, offline());
    refuse(&h.api.upsert_entry, offline());
    refuse(&h.api.upload_blocks, offline());
}

/// The network is back.
fn reconnect(h: &Harness) {
    give(&h.api.running, RunningEntryResponse { entry: None });
    give(&h.api.own_summary, summary_of(0, 0));
    give(&h.api.heartbeat, ());
    h.server.takes_entries(&h.api);
    h.server.takes_blocks(&h.api);
}

/// The queues set aside for that person.
fn set_aside_for(h: &Harness, user_id: &str) -> usize {
    h.files_starting(&format!("outbox.prev-{user_id}-")).len()
}

async fn person_on_disk(h: &Harness) -> serde_json::Value {
    h.read_json("session.json").await["userId"].take()
}

/// Sara used this computer before. Noa approves in her browser, and the app ends (Quit, Windows
/// closing) while it reads her account: her key is saved. She comes back and works offline.
#[test]
fn a_quit_during_a_sign_in_never_gives_one_persons_hours_to_another() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let first = h.boot().await;
        first.sign_out().await.unwrap();
        let slow = Gate::default();
        h.api.me.once_async(slow.then(|()| Ok(noa())));
        let asked = h.api.me.count();
        let signing_in = h.sign_in_as(&first, NOA);
        wait_for("the account being read", || h.api.me.count() > asked).await;
        soon("the quit", first.shutdown(Duration::from_secs(4))).await;
        drop(signing_in);
        assert_eq!(h.tokens.value().as_deref(), Some("tok-noa@demo.quart"));
        assert_eq!(person_on_disk(&h).await, U2);

        cut_off(&h);
        let tr = h.start().await;
        assert_eq!(user_name(&tr.view()), Some("Noa"));
        tr.start_timer(P1, None).await.unwrap();
        let hers = running_id(&tr);
        h.work(3 * MIN).await;
        tr.sign_out().await.unwrap();

        // Sara signs in: Noa's changes wait for Noa.
        reconnect(&h);
        give(&h.api.me, sara());
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        assert_eq!(h.server.entries.get(&hers), None);
        assert_eq!((set_aside_for(&h, U1), set_aside_for(&h, U2)), (0, 1));
        tr.sign_out().await.unwrap();
        give(&h.api.me, noa());
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        h.settle().await;
        assert_eq!(h.server.entries.get(&hers).unwrap().ended_at, Some(iso("09:03:00")));
    });
}

#[test]
fn a_person_who_cannot_be_written_down_is_not_signed_in() {
    scenario(async |h| {
        h.allow_logs(&[Line::Starting("Sign-in failed"), Line::Starting("Could not save the session")]);
        let tr = h.start().await;
        h.disk.before_write(|path, _| if path.contains("session.json") { FsAnswer::Fail(disk_full()) } else { FsAnswer::Go });
        assert_eq!(code(h.sign_in_as(&tr, SARA).await), BridgeErrorCode::Generic);
        assert!(!tr.view().signed_in);
        assert!(h.tokens.saved.borrow().is_empty());
        h.disk.write_freely();
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        assert_eq!(person_on_disk(&h).await, U1);
    });
}

/// session.json is damaged, or held by another program at one launch.
#[test]
fn a_session_file_lost_once_never_gives_one_persons_hours_to_the_next() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let first = h.boot().await;
        first.dispose();
        h.write_text("session.json", "");
        let tr = h.start().await;
        // Her key says who she is.
        assert_eq!(person_on_disk(&h).await, U1);

        cut_off(&h);
        tr.start_timer(P1, None).await.unwrap();
        let hers = running_id(&tr);
        h.work(MIN).await;
        tr.sign_out().await.unwrap();
        reconnect(&h);
        give(&h.api.me, noa());
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        h.settle().await;
        assert_eq!(h.server.entries.get(&hers), None);
        assert_eq!(set_aside_for(&h, U1), 1);
    });
}

#[test]
fn a_queue_says_whose_it_is_when_the_session_file_is_lost_offline() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let first = h.boot().await;
        cut_off(&h);
        first.start_timer(P1, None).await.unwrap();
        let hers = running_id(&first);
        h.work(MIN).await;
        first.dispose(); // killed
        h.write_text("session.json", "");
        let tr = h.start().await;
        assert!(tr.view().signed_in);
        tr.sign_out().await.unwrap();

        reconnect(&h);
        give(&h.api.me, noa());
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        h.settle().await;
        assert_eq!(h.server.entries.get(&hers), None);
        assert_eq!(set_aside_for(&h, U1), 1);
        tr.sign_out().await.unwrap();
        give(&h.api.me, sara());
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        assert!(h.server.entries.get(&hers).unwrap().ended_at.is_some());
    });
}

/// Every file that named its owner is lost: the changes are kept, for nobody.
#[test]
fn changes_nobody_is_known_to_have_made_are_not_the_next_persons() {
    scenario(async |h| {
        h.allow_logs(&[MOVED]);
        let change = json!({
            "id": "op-1", "kind": "entry", "entryId": E9, "attempts": 0, "nextAttemptAt": iso("08:00:00"),
            "body": { "projectId": P1, "taskId": null, "startedAt": iso("08:00:00"), "endedAt": iso("08:20:00"), "source": "desktop" }
        });
        h.write_json("outbox.json", &json!({ "version": 1, "ops": [change], "acceptedEntryIds": [] }));
        let tr = h.start().await;
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        assert_eq!((h.upserts(), tr.view().pending), (Vec::new(), 0));
        assert_eq!(set_aside_for(&h, "unknown"), 1);
        assert_eq!(notice_kinds(&tr), [NoticeKind::OutboxCorrupt]);
    });
}

/// Nothing the app does leaves this: a data folder copied, or put back by hand.
#[test]
fn a_key_of_someone_else_than_the_queues_owner_ends_the_session() {
    scenario(async |h| {
        h.allow_logs(&[Line::Starting("The saved key is another person's")]);
        let first = h.boot().await;
        first.dispose();
        h.tokens.set(Some("tok-noa@demo.quart"));
        give(&h.api.me, noa());
        let tr = h.start().await;
        assert!(!tr.view().signed_in);
        assert_eq!(notice_kinds(&tr), [NoticeKind::SignedOut]);
        assert_eq!(h.tokens.value(), None);
        assert_eq!(person_on_disk(&h).await, U1);
    });
}

/// Sara's key couldn't be deleted when she signed out, nor when Noa signs in.
#[test]
fn an_earlier_key_never_lies_beside_the_next_persons_name() {
    scenario(async |h| {
        h.allow_logs(&[Line::Starting("Could not delete the device token"), Line::Starting("Sign-in failed")]);
        let tr = h.boot().await;
        h.tokens.held.set(true);
        tr.sign_out().await.unwrap();
        give(&h.api.me, noa());
        assert_eq!(code(h.sign_in_as(&tr, NOA).await), BridgeErrorCode::Generic);
        h.settle().await;
        assert!(h.tokens.value().is_some());
        assert_ne!(person_on_disk(&h).await, U2);

        h.tokens.held.set(false);
        assert_eq!(h.sign_in_as(&tr, NOA).await, Ok(()));
        h.settle().await;
        assert_eq!(h.tokens.value().as_deref(), Some("tok-noa@demo.quart"));
        assert_eq!(person_on_disk(&h).await, U2);
    });
}

#[test]
fn a_sign_out_holds_even_when_the_file_of_the_key_cannot_be_deleted() {
    scenario(async |h| {
        h.allow_logs(&[Line::Starting("Could not delete the device token")]);
        let first = h.boot().await;
        h.tokens.held.set(true);
        first.sign_out().await.unwrap();
        h.settle().await;
        first.dispose();
        assert!(h.tokens.value().is_some());

        let second = h.start().await;
        assert!(!second.view().signed_in);
        second.dispose();
        h.tokens.held.set(false);
        let third = h.start().await;
        assert_eq!((third.view().signed_in, h.tokens.value()), (false, None));

        assert_eq!(h.sign_in_as(&third, SARA).await, Ok(()));
        h.settle().await;
        third.dispose();
        assert!(Rc::clone(&h.start().await).view().signed_in);
    });
}
