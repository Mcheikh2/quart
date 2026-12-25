//! `timer.json` (the `createFileTimerStore` tests of `apps/desktop/test/timer.test.ts`).

use std::cell::Cell;
use std::io;
use std::rc::Rc;

use quart_core::fs::RealFs;
use quart_core::testing::{FsAnswer, FsCall, MemFs, run};
use quart_core::timer_state::{OtherDevice, Running, StopRef, Stopped, TimerState};
use quart_tracking::{FileTimerStore, TimerStore};
use serde_json::{Value, json};

const FILE: &str = "data/timer.json";

fn running() -> TimerState {
    TimerState::Running(Running {
        entry_id: "11111111-1111-4111-8111-111111111111".into(),
        project_id: "44444444-4444-4444-8444-444444444444".into(),
        task_id: None,
        started_at: "2026-11-08T09:00:00.000Z".into(),
    })
}

/// What the store makes of a file holding `text`.
async fn loaded(text: &str) -> TimerState {
    let fs = MemFs::new();
    fs.put(FILE, text);
    FileTimerStore::new(FILE, fs).load().await.unwrap()
}

#[test]
fn a_file_that_cannot_be_read_is_an_error_not_stopped() {
    run(async {
        let fs = MemFs::new();
        fs.put(FILE, serde_json::to_vec(&running()).unwrap());
        fs.intercept(|call| match call {
            FsCall::Read(_) => FsAnswer::Fail(io::ErrorKind::ResourceBusy.into()),
            _ => FsAnswer::Go,
        });
        assert_eq!(FileTimerStore::new(FILE, fs).load().await.unwrap_err().kind(), io::ErrorKind::ResourceBusy);

        // On the real disk: a folder of that name.
        let dir = tempfile::tempdir().unwrap();
        assert!(FileTimerStore::new(dir.path(), Rc::new(RealFs)).load().await.is_err());
    });
}

#[test]
fn a_rename_refused_for_a_moment_is_tried_again() {
    run(async {
        let fs = MemFs::new();
        let tries = Rc::new(Cell::new(0));
        let count = tries.clone();
        fs.intercept(move |call| {
            if !matches!(call, FsCall::Rename { .. }) {
                return FsAnswer::Go;
            }
            count.set(count.get() + 1);
            if count.get() <= 2 { FsAnswer::Fail(io::ErrorKind::ResourceBusy.into()) } else { FsAnswer::Go }
        });
        FileTimerStore::new(FILE, fs.clone()).save(&running()).await.unwrap();
        assert_eq!(tries.get(), 3);
        assert_eq!(serde_json::from_slice::<TimerState>(&fs.get(FILE).unwrap()).unwrap(), running());
    });
}

#[test]
fn it_reads_back_what_it_wrote_and_falls_back_to_stopped() {
    run(async {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sub").join("timer.json");
        let store = FileTimerStore::new(&file, Rc::new(RealFs));
        assert_eq!(store.load().await.unwrap(), TimerState::default());
        store.save(&running()).await.unwrap();
        let text: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(text, serde_json::to_value(running()).unwrap());
        let names: Vec<_> = std::fs::read_dir(dir.path().join("sub")).unwrap().map(|f| f.unwrap().file_name()).collect();
        assert_eq!(names, ["timer.json"]);
        assert_eq!(FileTimerStore::new(&file, Rc::new(RealFs)).load().await.unwrap(), running());
        std::fs::write(&file, "{nope").unwrap();
        assert_eq!(store.load().await.unwrap(), TimerState::default());
    });
}

#[test]
fn a_save_that_fails_keeps_the_previous_file() {
    run(async {
        let fs = MemFs::new();
        let store = FileTimerStore::new(FILE, fs.clone());
        store.save(&running()).await.unwrap();
        fs.intercept(|call| match call {
            FsCall::Write { .. } => FsAnswer::Fail(io::Error::other("disk full")),
            _ => FsAnswer::Go,
        });
        assert!(store.save(&TimerState::default()).await.unwrap_err().to_string().contains("disk full"));
        assert_eq!(store.load().await.unwrap(), running());
        assert_eq!(fs.names("data"), ["timer.json"]);
    });
}

#[test]
fn a_state_from_an_older_app_means_this_timer_was_stopped_here() {
    run(async {
        let other = |other_device| TimerState::Stopped(Stopped { other_device: Some(other_device), ..Stopped::default() });
        assert_eq!(loaded(r#"{"status":"stopped","otherDevice":true}"#).await, other(OtherDevice::StoppedHere));
        assert_eq!(loaded(r#"{"status":"stopped","otherDevice":"elsewhere"}"#).await, other(OtherDevice::Elsewhere));
        assert_eq!(loaded(r#"{"status":"stopped","otherDevice":"nope"}"#).await, TimerState::default());
    });
}

#[test]
fn what_the_typescript_app_wrote_is_read_whole() {
    run(async {
        let stop = json!({ "entryId": "e", "at": "2026-11-08T09:30:00.000Z", "projectId": "p", "taskId": "t", "reissued": true });
        let text = json!({ "status": "stopped", "otherDevice": "stopped_here", "pendingStop": stop, "stopRejected": true });
        let expected = Stopped {
            other_device: Some(OtherDevice::StoppedHere),
            pending_stop: Some(StopRef {
                entry_id: "e".into(),
                at: "2026-11-08T09:30:00.000Z".into(),
                project_id: "p".into(),
                task_id: Some("t".into()),
                reissued: true,
            }),
            stop_rejected: true,
        };
        assert_eq!(loaded(&text.to_string()).await, TimerState::Stopped(expected));
        for malformed in ["", "null", "[]", r#"{"status":"paused"}"#, r#"{"status":"running","entryId":1}"#] {
            assert_eq!(loaded(malformed).await, TimerState::default(), "{malformed}");
        }
    });
}
