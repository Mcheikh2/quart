//! `Tracker: later fixes` (tracker.test.ts).

mod common;

use std::collections::HashMap;
use std::rc::Rc;

use common::*;
use quart_core::api::ScreenshotDto;
use quart_core::bridge::{BridgeErrorCode, NoticeKind};
use quart_core::ports::Capture;
use quart_core::server_url::ServerSetting;
use quart_core::testing::Gate;
use quart_tracker::TrackerDeps;

#[test]
fn the_server_address_is_refused_while_changes_for_this_server_are_still_queued() {
    scenario(async |h| {
        let server = Rc::new(ServerSetting::new(DEFAULT_SERVER));
        let tr = h.boot_with(TrackerDeps { server: server.clone(), ..h.deps() }).await;
        refuse(&h.api.upsert_entry, offline());
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        tr.sign_out().await.unwrap();
        assert!(!tr.view().signed_in);
        assert!(tr.view().pending > 0);

        // Another server would get (and acknowledge) changes made for this one.
        let waiting = "Des modifications attendent encore d'être envoyées à ce serveur. Reconnectez-vous pour les envoyer avant de changer d'adresse.";
        assert_eq!(
            tr.set_server_url(Some("https://staging.example.com")).await,
            failure(BridgeErrorCode::ChangesWaiting, waiting)
        );
        assert_eq!(server.url(), DEFAULT_SERVER);
        // The same address again is no change.
        assert_eq!(tr.set_server_url(Some("http://localhost:3000/")).await, Ok(()));
        assert_eq!(tr.set_server_url(None).await, Ok(()));
        assert_eq!(server.url(), DEFAULT_SERVER);
    });
}

#[test]
fn the_server_address_is_refused_while_a_sign_in_is_still_in_flight() {
    scenario(async |h| {
        let tr = h.start().await;
        // The page is still open in the browser (the person is typing there).
        let gate = Gate::default();
        h.browser.approves_after(&gate, 1, SARA);
        let signing_in = h.sign_in_as(&tr, SARA);
        wait_for("the browser", || h.browser.is_waiting()).await;
        assert_eq!(code(tr.set_server_url(Some("https://x.example")).await), BridgeErrorCode::SignedIn);
        gate.open();
        assert_eq!(soon("the sign-in", signing_in).await, Ok(()));
    });
}

/// The company's status changed while this computer was away: only the cached `me` says so.
fn a_cached_status_stops_a_running_timer_at_launch_offline(status: &'static str, notice: NoticeKind) {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN).await;
        h.settle().await;
        tr.dispose();

        let mut cached = h.read_json("session.json").await;
        assert_eq!(cached["me"]["company"]["status"], "active");
        cached["me"]["company"]["status"] = status.into();
        h.write_json("session.json", &cached);
        refuse(&h.api.me, offline());
        refuse(&h.api.running, offline());
        refuse(&h.api.upsert_entry, offline());
        refuse(&h.api.own_summary, offline());
        refuse(&h.api.heartbeat, offline());
        refuse(&h.api.upload_blocks, offline());
        let again = h.start().await;

        let view = again.view();
        assert!(view.signed_in && !view.online && !view.timer.is_running());
        assert!(view.last_stop_by_status);
        assert_eq!(notice_kinds(&again), [notice]);
        assert!(!h.hook.is_active());
        again.start_timer(P1, None).await.unwrap();
        assert!(!is_running(&again));
    });
}

#[test]
fn a_cached_read_only_company_stops_a_running_timer_at_launch_offline() {
    a_cached_status_stops_a_running_timer_at_launch_offline("read_only", NoticeKind::CompanyReadOnly);
}

#[test]
fn a_cached_suspended_company_stops_a_running_timer_at_launch_offline() {
    a_cached_status_stops_a_running_timer_at_launch_offline("suspended", NoticeKind::CompanySuspended);
}

#[test]
fn the_last_screenshot_says_how_many_screens_it_holds_from_when_this_device_took_it() {
    scenario(async |h| {
        let tr = h.boot().await;
        h.capturer.0.once(|()| {
            let ((left, left_image), (right, right_image)) = (display("1", 0), display("2", 1920));
            let images = HashMap::from([(left.id.clone(), left_image), (right.id.clone(), right_image)]);
            Ok(Capture { displays: vec![left, right], images })
        });
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:06:00").await;
        let request = h.server.shot_calls.borrow().first().expect("a screenshot sent").request.clone();
        let shot = ScreenshotDto {
            id: request.screenshot_id,
            block_start: request.block_start,
            taken_at: request.taken_at,
            blurred: false,
            thumb_url: "https://store.test/t".into(),
            deletable: false,
        };
        give(&h.api.list_screenshots, vec![shot.clone()]);
        h.work(MIN).await;
        let view = tr.view();
        assert_eq!((view.last_shot.map(|s| s.id), view.last_shot_displays), (Some(shot.id.clone()), Some(2)));

        // One this device didn't take (another computer, or before a restart): unknown.
        give(&h.api.list_screenshots, vec![ScreenshotDto { id: E9.into(), taken_at: iso("09:06:30"), ..shot }]);
        h.work(MIN).await;
        let view = tr.view();
        assert_eq!((view.last_shot.map(|s| s.id), view.last_shot_displays), (Some(E9.to_owned()), None));
    });
}
