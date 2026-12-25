//! The outbox's guarantees (`apps/desktop/test/outbox.test.ts`): in order, durable, never half a
//! file, never a lost one.

use std::cell::{Cell, RefCell};
use std::io;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use quart_core::api::{EntrySource, EntryUpsert};
use quart_core::fs::{FileSystem, RealFs, remove_with_retry};
use quart_core::outbox::{OpPayload, Outbox, OutboxError, OutboxOp};
use quart_core::testing::{FsAnswer, FsCall, MemFs, run};
use quart_core::time::parse_iso;

const E1: &str = "11111111-1111-4111-8111-111111111111";
const P1: &str = "22222222-2222-4222-8222-222222222222";
const FILE: &str = "data/outbox.json";

fn entry_op(id: &str) -> OutboxOp {
    let body = EntryUpsert {
        project_id: P1.into(),
        task_id: None,
        started_at: "2026-11-08T09:00:00.000Z".into(),
        ended_at: None,
        source: EntrySource::Desktop,
    };
    OutboxOp::with_id(id, OpPayload::Entry { entry_id: E1.into(), body })
}

async fn open(fs: &Rc<MemFs>) -> Rc<Outbox> {
    Outbox::open(FILE, fs.clone(), 0).await.unwrap()
}

fn ids(outbox: &Rc<Outbox>) -> Vec<String> {
    outbox.list().iter().map(|o| o.id.clone()).collect()
}

/// Windows refusing for a moment: an antivirus holds the file.
fn busy() -> io::Error {
    io::ErrorKind::ResourceBusy.into()
}

#[test]
fn it_is_first_in_first_out_and_persists_every_change() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        assert_eq!((outbox.size(), outbox.head(), outbox.corrupt_backup()), (0, None, None));
        outbox.enqueue(entry_op("a")).await.unwrap();
        outbox.enqueue(entry_op("b")).await.unwrap();
        let generated = OutboxOp::blocks(Vec::new());
        let third = generated.id.clone();
        assert_eq!(third.len(), 36);
        outbox.enqueue(generated).await.unwrap();
        let head = outbox.head().unwrap();
        assert_eq!((head.id.as_str(), head.attempts, head.next_attempt_at.as_str()), ("a", 0, "1970-01-01T00:00:00.000Z"));

        let again = open(&fs).await;
        assert_eq!(ids(&again), ["a", "b", &third]);
        again.ack("a", &[]).await.unwrap();
        again.reschedule("b", parse_iso("2026-11-08T10:00:05.000Z").unwrap()).await.unwrap();

        let last = open(&fs).await;
        assert_eq!(ids(&last), ["b", &third]);
        let head = last.head().unwrap();
        assert_eq!((head.attempts, head.next_attempt_at.as_str()), (1, "2026-11-08T10:00:05.000Z"));
        // Unknown ids are fine.
        last.ack("missing", &[]).await.unwrap();
        last.reschedule("missing", 0).await.unwrap();
        assert_eq!(last.size(), 2);
    });
}

#[test]
fn the_file_is_the_one_the_typescript_app_writes() {
    run(async {
        let fs = MemFs::new();
        open(&fs).await.enqueue(entry_op("a")).await.unwrap();
        let json: serde_json::Value = serde_json::from_str(&fs.text(FILE).unwrap()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "version": 1,
                "ops": [{
                    "id": "a", "attempts": 0, "nextAttemptAt": "1970-01-01T00:00:00.000Z", "kind": "entry", "entryId": E1,
                    "body": { "projectId": P1, "taskId": null, "startedAt": "2026-11-08T09:00:00.000Z", "endedAt": null, "source": "desktop" },
                }],
                "acceptedEntryIds": [],
            })
        );
    });
}

#[test]
fn changes_asked_for_together_are_applied_in_order() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        let (a, b, c) = tokio::join!(outbox.enqueue(entry_op("a")), outbox.enqueue(entry_op("b")), outbox.enqueue(entry_op("c")));
        a.and(b).and(c).unwrap();
        assert_eq!(ids(&outbox), ["a", "b", "c"]);
        assert_eq!(ids(&open(&fs).await), ["a", "b", "c"]);
    });
}

#[test]
fn a_change_whose_caller_gave_up_is_still_written_whole() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        let gate = Rc::new(tokio::sync::Notify::new());
        let hold = gate.clone();
        fs.intercept(move |call| match call {
            FsCall::Write { .. } => {
                let hold = hold.clone();
                FsAnswer::Wait(Box::pin(async move { hold.notified().await }))
            }
            _ => FsAnswer::Go,
        });
        let gave_up = tokio::time::timeout(std::time::Duration::from_millis(5), outbox.enqueue(entry_op("a"))).await;
        assert!(gave_up.is_err());
        fs.stop_intercepting();
        gate.notify_one();
        outbox.enqueue(entry_op("b")).await.unwrap();
        assert_eq!(ids(&outbox), ["a", "b"]);
        assert_eq!(ids(&open(&fs).await), ["a", "b"]);
    });
}

#[test]
fn edit_rewrites_the_queue_in_one_write() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        outbox.enqueue(entry_op("a")).await.unwrap();
        outbox.enqueue(entry_op("b")).await.unwrap();
        let writes = Rc::new(Cell::new(0));
        let count = writes.clone();
        fs.intercept(move |call| {
            if matches!(call, FsCall::Write { .. }) {
                count.set(count.get() + 1);
            }
            FsAnswer::Go
        });
        outbox.edit(|ops| vec![entry_op("z"), ops[1].clone()], &[]).await.unwrap();
        assert_eq!(writes.get(), 1);
        assert_eq!(ids(&open(&fs).await), ["z", "b"]);
    });
}

#[test]
fn malformed_and_duplicate_ops_are_refused() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        outbox.enqueue(entry_op("a")).await.unwrap();
        assert!(matches!(outbox.enqueue(entry_op("a")).await, Err(OutboxError::Duplicate(_))));
        assert!(matches!(outbox.enqueue(entry_op("")).await, Err(OutboxError::Malformed)));
        let undated = OutboxOp { next_attempt_at: "soon".into(), ..entry_op("c") };
        assert!(matches!(outbox.enqueue(undated).await, Err(OutboxError::Malformed)));
        assert!(matches!(outbox.edit(|_| vec![entry_op("x"), entry_op("x")], &[]).await, Err(OutboxError::Duplicate(_))));
        assert_eq!(ids(&outbox), ["a"]);
        assert_eq!(ids(&open(&fs).await), ["a"]);
    });
}

#[test]
fn accepted_entries_are_recorded_with_the_ack_and_survive_a_reopen() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        outbox.enqueue(entry_op("a")).await.unwrap();
        assert!(!outbox.is_entry_accepted("ABCDEF00-0000-4000-8000-000000000000"));
        outbox.ack("a", &["ABCDEF00-0000-4000-8000-000000000000".into()]).await.unwrap();
        assert_eq!(outbox.size(), 0);
        assert!(!outbox.is_entry_accepted(P1));
        let again = open(&fs).await;
        assert!(again.is_entry_accepted("abcdef00-0000-4000-8000-000000000000"));
        assert!(again.is_entry_accepted("ABCDEF00-0000-4000-8000-000000000000"));
        // `edit` records them in the same write too.
        again.edit(<[OutboxOp]>::to_vec, &[P1.into()]).await.unwrap();
        assert!(open(&fs).await.is_entry_accepted(P1));
    });
}

#[test]
fn the_500_most_recently_accepted_entries_are_remembered() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        let id = |n: usize| format!("00000000-0000-4000-8000-{n:012}");
        outbox.ack("none", &(0..500).map(id).collect::<Vec<_>>()).await.unwrap();
        outbox.ack("none", &[id(0)]).await.unwrap(); // accepted again: now the most recent
        outbox.ack("none", &[id(500)]).await.unwrap();
        let again = open(&fs).await;
        assert!(again.is_entry_accepted(&id(0)));
        assert!(!again.is_entry_accepted(&id(1))); // the oldest one went
        assert!(again.is_entry_accepted(&id(2)) && again.is_entry_accepted(&id(500)));
    });
}

#[test]
fn a_file_from_before_accepted_entries_still_loads() {
    run(async {
        let fs = MemFs::new();
        fs.put(FILE, r#"{"version":1,"ops":[]}"#);
        let outbox = open(&fs).await;
        assert!(outbox.corrupt_backup().is_none() && !outbox.is_entry_accepted(E1));
    });
}

#[test]
fn a_list_handed_out_does_not_change() {
    run(async {
        let outbox = open(&MemFs::new()).await;
        outbox.enqueue(entry_op("a")).await.unwrap();
        let before = outbox.list();
        outbox.ack("a", &[]).await.unwrap();
        assert_eq!((before.len(), outbox.size()), (1, 0));
    });
}

#[test]
fn a_crash_while_writing_leaves_the_previous_file() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        outbox.enqueue(entry_op("a")).await.unwrap();
        let before = fs.text(FILE);
        fs.intercept(|call| match call {
            FsCall::Write { .. } => FsAnswer::Fail(io::Error::other("power cut")),
            _ => FsAnswer::Go,
        });
        let failed = outbox.enqueue(entry_op("b")).await.unwrap_err();
        assert!(failed.to_string().contains("power cut"));
        assert_eq!(ids(&outbox), ["a"]);
        assert_eq!(fs.text(FILE), before);
        fs.stop_intercepting();

        // A real crash leaves the temporary file behind: the next launch ignores and removes it.
        fs.put(format!("{FILE}.tmp"), r#"{"version":1,"ops":[{"id":"#);
        let next = open(&fs).await;
        assert!(next.corrupt_backup().is_none());
        assert_eq!(ids(&next), ["a"]);
        assert_eq!(fs.names("data"), ["outbox.json"]);
    });
}

#[test]
fn the_temporary_file_reaches_the_disk_before_it_replaces_the_outbox() {
    run(async {
        let fs = MemFs::new();
        let steps = Rc::new(RefCell::new(Vec::new()));
        let seen = steps.clone();
        let outbox = open(&fs).await;
        fs.intercept(move |call| {
            match call {
                FsCall::Write { path, flush, .. } => seen.borrow_mut().push(format!("write {} flush={flush}", path.display())),
                FsCall::Rename { .. } => seen.borrow_mut().push("rename".into()),
                _ => {}
            }
            FsAnswer::Go
        });
        outbox.enqueue(entry_op("a")).await.unwrap();
        assert_eq!(*steps.borrow(), [format!("write {FILE}.tmp flush=true"), "rename".into()]);
    });
}

#[test]
fn a_failed_rename_keeps_the_previous_state_and_leaves_nothing_behind() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        outbox.enqueue(entry_op("a")).await.unwrap();
        fs.intercept(|call| match call {
            FsCall::Rename { .. } => FsAnswer::Fail(io::Error::other("disk gone")),
            _ => FsAnswer::Go,
        });
        assert!(outbox.ack("a", &[]).await.unwrap_err().to_string().contains("disk gone"));
        assert_eq!(outbox.size(), 1);
        assert_eq!(fs.names("data"), ["outbox.json"]);
        fs.stop_intercepting();
        assert_eq!(open(&fs).await.size(), 1);
    });
}

#[test]
fn a_rename_refused_for_a_moment_is_tried_again() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        let tries = Rc::new(Cell::new(0));
        let count = tries.clone();
        fs.intercept(move |call| match call {
            FsCall::Rename { .. } => {
                count.set(count.get() + 1);
                if count.get() < 3 { FsAnswer::Fail(busy()) } else { FsAnswer::Go }
            }
            _ => FsAnswer::Go,
        });
        outbox.enqueue(entry_op("a")).await.unwrap();
        assert_eq!(tries.get(), 3);
        fs.stop_intercepting();
        assert_eq!(open(&fs).await.size(), 1);
    });
}

#[test]
fn a_corrupt_file_is_moved_aside_never_deleted() {
    let backup = PathBuf::from("data/outbox.corrupt-2026-11-08T10-11-12-345Z.json");
    for (what, content) in [
        ("unparseable", r#"{"version":1,"ops":[{"id":"a","#),
        ("wrong shape", r#"{"version":1,"ops":[{"id":"a","kind":"entry"}]}"#),
        ("not an object", "[1,2,3]"),
        ("another version", r#"{"version":2,"ops":[]}"#),
        ("bad accepted entries", r#"{"version":1,"ops":[],"acceptedEntryIds":[42]}"#),
    ] {
        let backup = backup.clone();
        run(async move {
            let fs = MemFs::new();
            fs.put(FILE, content);
            let now = parse_iso("2026-11-08T10:11:12.345Z").unwrap();
            let outbox = Outbox::open(FILE, fs.clone(), now).await.unwrap();
            assert_eq!(outbox.size(), 0, "{what}");
            assert_eq!(outbox.corrupt_backup(), Some(backup.as_path()), "{what}");
            assert_eq!(fs.text(&backup).as_deref(), Some(content), "{what}");
            outbox.enqueue(entry_op("b")).await.unwrap();
            let again = open(&fs).await;
            assert!(again.corrupt_backup().is_none());
            assert_eq!(ids(&again), ["b"]);
        });
    }
}

#[test]
fn close_lets_the_writes_asked_for_finish_then_refuses_every_write() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        let first = outbox.enqueue(entry_op("a"));
        let closed = outbox.close();
        let late = outbox.enqueue(entry_op("b"));
        // The order is the calls', whichever is waited for first.
        assert!(matches!(late.await, Err(OutboxError::Closed)));
        closed.await;
        first.await.unwrap();
        assert!(matches!(outbox.edit(<[OutboxOp]>::to_vec, &[]).await, Err(OutboxError::Closed)));
        assert_eq!(ids(&open(&fs).await), ["a"]);
    });
}

#[test]
fn a_delete_refused_for_a_moment_is_tried_again_then_given_up() {
    run(async {
        let fs = MemFs::new();
        let shot = Path::new("data/shot.webp");
        fs.put(shot, "x");
        let tries = Rc::new(Cell::new(0));
        let count = tries.clone();
        fs.intercept(move |_| {
            count.set(count.get() + 1);
            if count.get() < 4 { FsAnswer::Fail(busy()) } else { FsAnswer::Go }
        });
        remove_with_retry(&*fs, shot).await.unwrap();
        assert_eq!((tries.get(), fs.get(shot)), (4, None));

        let count = tries.clone();
        fs.intercept(move |_| {
            count.set(count.get() + 1);
            FsAnswer::Fail(busy())
        });
        tries.set(0);
        assert!(remove_with_retry(&*fs, shot).await.is_err());
        assert_eq!(tries.get(), 5);
    });
}

#[test]
fn a_file_that_cannot_be_read_now_is_left_alone() {
    run(async {
        let fs = MemFs::new();
        fs.put(FILE, r#"{"version":1,"ops":[]}"#);
        fs.intercept(|call| match call {
            FsCall::Read(_) => FsAnswer::Fail(busy()),
            _ => FsAnswer::Go,
        });
        assert!(Outbox::open(FILE, fs.clone(), 0).await.is_err());
        assert_eq!(fs.names("data"), ["outbox.json"]);
    });
}

#[test]
fn on_a_real_disk_it_reopens_replaces_and_cleans_up() {
    run(async {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("quart").join("outbox.json");
        let fs = Rc::new(RealFs);
        let outbox = Outbox::open(&file, fs.clone(), 0).await.unwrap();
        for id in ["a", "b", "c"] {
            outbox.enqueue(entry_op(id)).await.unwrap();
        }
        outbox.ack("a", &[E1.into()]).await.unwrap();
        let again = Outbox::open(&file, fs.clone(), 0).await.unwrap();
        assert_eq!(ids(&again), ["b", "c"]);
        assert!(again.is_entry_accepted(E1));
        assert_eq!(fs.list(file.parent().unwrap()).await.unwrap(), ["outbox.json"]);
        // Removing what isn't there is fine; reading it is "not found".
        fs.remove(&dir.path().join("nothing")).await.unwrap();
        assert_eq!(fs.read(&dir.path().join("nothing")).await.unwrap_err().kind(), io::ErrorKind::NotFound);
    });
}

#[test]
fn a_queue_says_whose_it_is() {
    run(async {
        let fs = MemFs::new();
        let outbox = open(&fs).await;
        assert_eq!(outbox.owner(), None);
        outbox.enqueue(entry_op("a")).await.unwrap();
        // A file written before its owner was known.
        let again = open(&fs).await;
        assert_eq!((again.owner(), again.size()), (None, 1));
        again.set_owner("sara");
        again.enqueue(entry_op("b")).await.unwrap();
        for id in ["a", "b"] {
            open(&fs).await.ack(id, &[]).await.unwrap();
        }
        let empty = open(&fs).await;
        assert_eq!((empty.owner().as_deref(), empty.size()), (Some("sara"), 0));
    });
}
