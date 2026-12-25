//! One short run from the sign-in to the end, and what happens when a sign-in, a sign-out, the
//! shutdown and `dispose` meet half-way (the list is in `account`).

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;

use quart_core::bridge::{BridgeErrorCode, NoticeKind};
use quart_core::errors::ClientError;
use quart_core::testing::{Gate, run, yield_all};
use quart_core::time::{MINUTE_MS, Ms, SECOND_MS, iso, parse_iso};

use super::{PROJECT, START, World, grant, login, stored};

fn at(ms: Ms) -> String {
    iso(parse_iso(START).unwrap() + ms)
}

#[test]
fn a_run_from_the_sign_in_to_the_end() {
    run(async {
        let w = World::signed_in().await;
        let views = Rc::new(RefCell::new(Vec::new()));
        let seen = views.clone();
        let listening = w.tracker.on_view(Rc::new(move |view| seen.borrow_mut().push(view.timer.is_running())));
        assert!(w.tracker.view().signed_in);
        assert_eq!(w.computer.key.borrow().as_deref(), Some("key-1"));

        w.tracker.start_timer(PROJECT, None).await.unwrap();
        for _ in 0..60 {
            w.press_a_key();
            w.time.advance(SECOND_MS).await;
        }
        w.tracker.stop().await.unwrap();
        assert!(w.computer.hook.borrow().is_none());
        w.tracker.settled().await;

        let id = "00000000-0000-4000-8000-000000000001".to_owned();
        assert_eq!(w.entries_sent(), [(id.clone(), None), (id.clone(), Some(at(MINUTE_MS)))]);
        let blocks: Vec<_> = w.api.upload_blocks.calls().into_iter().flatten().collect();
        assert_eq!(blocks.len(), 1);
        assert_eq!((blocks[0].entry_id.as_str(), blocks[0].block_start.as_str()), (id.as_str(), START));
        assert_eq!((blocks[0].tracked_seconds, blocks[0].keyboard_seconds, blocks[0].idle_seconds), (60, 60, 0));

        w.tracker.sign_out().await.unwrap();
        w.tracker.settled().await;
        let view = w.tracker.view();
        assert!(!view.signed_in && view.pending == 0 && view.user.is_none());
        assert_eq!(w.computer.key.borrow().as_deref(), None);
        assert!(views.borrow().contains(&true) && views.borrow().last() == Some(&false));
        drop(listening);

        w.tracker.shutdown(Duration::ZERO).await;
        w.assert_over();
        assert_eq!(*w.log.borrow(), [] as [&str; 0]);
    });
}

#[test]
fn a_command_runs_to_its_end_when_nobody_waits_for_it() {
    run(async {
        let w = World::signed_in().await;
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        w.time.advance(10 * SECOND_MS).await;
        drop(w.tracker.stop());
        // From the press on nothing more is counted, before anything is written.
        assert!(w.computer.hook.borrow().is_none());
        w.time.advance(SECOND_MS).await;
        w.tracker.settled().await;
        assert_eq!(w.entries_sent().last().unwrap().1, Some(at(10 * SECOND_MS)));
    });
}

#[test]
fn a_sign_in_given_up_while_the_server_is_asked_never_opens_the_browser() {
    run(async {
        type GiveUp = fn(&World);
        let ways: [GiveUp; 4] = [
            |w| w.tracker.cancel_sign_in(),
            |w| drop(w.tracker.sign_out()),
            |w| drop(w.tracker.shutdown(Duration::ZERO)),
            |w| w.tracker.dispose(),
        ];
        for give_up in ways {
            let w = World::new().await;
            let gate = Gate::default();
            w.api.ping.once_async(gate.then(|()| Ok(())));
            let signing_in = w.tracker.sign_in();
            yield_all().await;
            give_up(&w);
            gate.open();
            assert_eq!(signing_in.await.unwrap_err().code, BridgeErrorCode::Cancelled);
            assert_eq!((w.browser.request.count(), w.api.device_code.count()), (0, 0));
        }
    });
}

#[test]
fn a_cancel_once_the_code_is_being_traded_does_nothing() {
    run(async {
        let w = World::new().await;
        let gate = Gate::default();
        w.api.device_code.once_async(gate.then(|_| Ok(login())));
        let signing_in = w.tracker.sign_in();
        yield_all().await;
        assert_eq!(w.api.device_code.count(), 1);
        w.tracker.cancel_sign_in();
        assert_eq!(w.browser.cancelled.get(), 0);
        gate.open();
        signing_in.await.unwrap();
        assert!(w.tracker.view().signed_in);
    });
}

#[test]
fn a_sign_out_during_the_trade_signs_out_right_after_the_sign_in() {
    run(async {
        let w = World::new().await;
        let gate = Gate::default();
        w.api.device_code.once_async(gate.then(|_| Ok(login())));
        let signing_in = w.tracker.sign_in();
        yield_all().await;
        let signing_out = w.tracker.sign_out();
        gate.open();
        signing_in.await.unwrap();
        signing_out.await.unwrap();
        assert!(!w.tracker.view().signed_in);
        assert_eq!(w.computer.key.borrow().as_deref(), None);
    });
}

#[test]
fn a_tracker_disposed_during_the_trade_starts_nothing() {
    run(async {
        let w = World::new().await;
        let gate = Gate::default();
        w.api.device_code.once_async(gate.then(|_| Ok(login())));
        let signing_in = w.tracker.sign_in();
        yield_all().await;
        w.tracker.dispose();
        gate.open();
        signing_in.await.unwrap();
        yield_all().await;
        w.assert_over();
        let asked = w.api.me.count();
        w.time.advance(20 * MINUTE_MS).await;
        assert_eq!(w.api.me.count(), asked);
    });
}

#[test]
fn the_app_can_end_during_a_sign_out_that_still_drains() {
    run(async {
        let w = World::signed_in().await;
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        w.tracker.settled().await;
        w.time.advance(5 * SECOND_MS).await;
        let gate = Gate::default();
        w.api.upsert_entry.once_async(gate.then(|sent| Ok(stored(sent))));
        let signing_out = w.tracker.sign_out();
        yield_all().await;
        assert!(w.computer.hook.borrow().is_none());

        // The server is silent: the app waits for its own time at most.
        let ending = Rc::new(Cell::new(false));
        let (ended, run) = (ending.clone(), w.tracker.shutdown(Duration::from_secs(2)));
        let ending_run = quart_core::task::start(async move {
            run.await;
            ended.set(true);
        });
        yield_all().await;
        w.time.advance(1_999).await;
        assert!(!ending.get());
        w.time.advance(1).await;
        assert!(ending.get());
        ending_run.await;
        assert!(w.tracker.view().pending > 0);
        assert_eq!(w.power.listeners(), 0);

        // What was under way goes on to its end, and starts nothing more.
        w.time.advance(5 * SECOND_MS).await;
        signing_out.await.unwrap();
        gate.open();
        yield_all().await;
        w.assert_over();
    });
}

#[test]
fn a_start_is_refused_with_a_notice_while_the_browser_is_waited_for() {
    run(async {
        let w = World::new().await;
        w.browser.request.once_async(Gate::default().then(|()| Ok(grant())));
        drop(w.tracker.sign_in());
        yield_all().await;
        assert!(w.tracker.view().browser_sign_in);
        w.tracker.start_timer(PROJECT, None).await.unwrap();
        assert_eq!(w.tracker.view().notices[0].kind, NoticeKind::AccountBusy);
        assert_eq!(w.entries_sent(), []);
    });
}

#[test]
fn an_offline_sign_in_says_so_in_the_systems_language() {
    run(async {
        let w = World::new().await;
        w.api.ping.answer(|()| Err(ClientError::network("offline")));
        let failure = w.tracker.sign_in().await.unwrap_err();
        assert_eq!(failure.code, BridgeErrorCode::Offline);
        assert!(failure.error.starts_with("Can't reach the Quart server"));
        assert!(!w.tracker.view().online);
        assert_eq!(*w.log.borrow(), [] as [&str; 0]);
    });
}
