//! `Tracker: what the window and the tray show` (tracker.test.ts).

mod common;

use std::rc::Rc;

use common::*;
use quart_core::api::{CompanyStatus, Platform, ScreenshotDto};
use quart_core::bridge::{BridgeErrorCode, NoticeKind, Selection};
use quart_core::i18n::Locale;
use quart_core::ports::FetchedImage;
use quart_core::server_url::ServerSetting;
use quart_tracker::TrackerDeps;
use serde_json::json;

const EN_SUSPENDED: &str = "Your company's account is suspended. For any question, write to contact@quart.app.";

#[test]
fn the_server_address_must_be_https_and_changes_only_while_signed_out() {
    scenario(async |h| {
        let server = Rc::new(ServerSetting::new(DEFAULT_SERVER));
        let tr = h.start_with(TrackerDeps { server: server.clone(), ..h.deps() }).await;
        assert_eq!(tr.view().server_url, DEFAULT_SERVER);
        assert_eq!(tr.view().default_server_url, DEFAULT_SERVER);

        assert_eq!(code(tr.set_server_url(Some("http://quart.example.com")).await), BridgeErrorCode::InvalidUrl);
        assert_eq!(code(tr.set_server_url(Some("ftp://quart.example.com")).await), BridgeErrorCode::InvalidUrl);
        assert_eq!(server.url(), DEFAULT_SERVER);

        assert_eq!(tr.set_server_url(Some(" https://Quart.Example.com/ ")).await, Ok(()));
        assert_eq!(server.url(), "https://quart.example.com");
        assert_eq!(tr.view().server_url, "https://quart.example.com");
        assert_eq!(tr.view().default_server_url, DEFAULT_SERVER);
        // Kept next to the outbox, and read back at the next launch.
        assert_eq!(h.read_json("config.json").await, json!({ "version": 1, "serverUrl": "https://quart.example.com" }));
        tr.dispose();
        server.set(None);
        let again = h.start_with(TrackerDeps { server: server.clone(), ..h.deps() }).await;
        assert_eq!(server.url(), "https://quart.example.com");

        assert_eq!(h.sign_in_as(&again, SARA).await, Ok(()));
        assert_eq!(code(again.set_server_url(Some("https://other.example.com")).await), BridgeErrorCode::SignedIn);
        assert_eq!(code(again.set_server_url(None).await), BridgeErrorCode::SignedIn);
        assert_eq!(server.url(), "https://quart.example.com");

        again.sign_out().await.unwrap();
        assert_eq!(again.set_server_url(None).await, Ok(()));
        assert_eq!(again.view().server_url, DEFAULT_SERVER);
        assert_eq!(h.read_json("config.json").await, json!({ "version": 1, "serverUrl": null }));
    });
}

#[test]
fn the_view_carries_the_language_platform_session_sync_time_last_stop_and_last_selection() {
    let selection = |project_id: &str, task_id: Option<&str>| {
        Some(Selection { project_id: project_id.into(), task_id: task_id.map(str::to_owned) })
    };
    scenario(async |h| {
        let tr = h.boot().await;
        let view = tr.view();
        assert_eq!((view.locale, view.platform), (Locale::Fr, Platform::Windows));
        assert!(view.persistent_session);
        assert_eq!(view.last_selection, None);
        assert_eq!((view.last_stopped_at, view.last_stop_by_status), (None, false));
        assert_eq!(view.seller_contact, "contact@quart.app");
        assert_eq!(view.last_shot_displays, None);
        let company = view.company.unwrap();
        assert_eq!((company.name.as_str(), company.status), ("Demo", CompanyStatus::Active));
        assert_eq!(view.last_sync_at, Some(iso("09:00:00")));

        tr.start_timer(P1, Some(K1)).await.unwrap();
        assert_eq!(tr.view().last_selection, selection(P1, Some(K1)));
        h.work(MIN).await;
        tr.switch_to(P2, None).await.unwrap();
        assert_eq!(tr.view().last_selection, selection(P2, None));
        h.work(MIN).await;
        tr.stop().await.unwrap();
        h.settle().await;
        let view = tr.view();
        assert_eq!((view.last_stopped_at, view.last_stop_by_status), (Some(iso("09:02:00")), false));
        assert_eq!((view.pending, view.last_sync_at), (0, Some(iso("09:02:00"))));

        // Each answer from the server with nothing waiting moves the sync time (the minute's summary).
        h.until("09:05:00").await;
        assert_eq!(tr.view().last_sync_at, Some(iso("09:05:00")));
        // With changes stuck in the queue, it stays where it was.
        refuse(&h.api.upsert_entry, offline());
        tr.start_timer(P1, None).await.unwrap();
        h.work(2 * MIN).await;
        assert!(tr.view().pending > 0);
        assert_eq!(tr.view().last_sync_at, Some(iso("09:05:00")));

        // The last stop and selection survive a restart.
        tr.stop().await.unwrap();
        tr.sign_out().await.unwrap();
        let view = tr.view();
        assert!(!view.signed_in);
        assert_eq!((view.user, view.last_sync_at), (None, None));
        h.settle().await;
        tr.dispose();
        let again = h.start().await;
        assert_eq!(again.view().last_selection, selection(P1, None));
        assert_eq!(again.view().last_stopped_at, Some(iso("09:07:00")));
    });
}

#[test]
fn the_sync_time_moves_as_soon_as_a_send_empties_the_queue_not_at_the_next_minute() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work(MIN + 30 * SEC).await;
        tr.stop().await.unwrap();
        h.settle().await;
        assert_eq!((tr.view().pending, tr.view().last_sync_at), (0, Some(iso("09:01:30"))));
    });
}

#[test]
fn a_session_the_system_cannot_encrypt_is_reported() {
    scenario(async |h| {
        h.tokens.persistent.set(false);
        let tr = h.start().await;
        assert!(!tr.view().persistent_session);
    });
}

#[test]
fn a_stop_caused_by_the_company_status_says_so() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        refuse(&h.api.upload_blocks, api_error(403, "company_read_only"));
        h.work_until("09:10:30").await;
        let view = tr.view();
        assert!(!view.timer.is_running());
        assert!(view.last_stop_by_status);
        assert!(view.last_stopped_at.unwrap().starts_with("2026-11-09T09:10:"));
    });
}

#[test]
fn a_suspended_company_has_its_own_notice_blocks_a_start_and_clears_on_reactivation() {
    let with_status = |status| sara_with(|me| me.company.status = status);
    scenario(async |h| {
        give(&h.api.me, with_status(CompanyStatus::Suspended));
        let tr = h.boot().await;
        let view = tr.view();
        assert_eq!(view.company.unwrap().status, CompanyStatus::Suspended);
        assert_eq!(view.notices.len(), 1);
        let notice = &view.notices[0];
        assert_eq!((notice.id.as_str(), notice.kind), ("company_suspended", NoticeKind::CompanySuspended));
        assert_eq!(notice.title, "Compte suspendu");
        assert_eq!(notice.text, "Le compte de votre entreprise est suspendu. Pour toute question, écrivez à contact@quart.app.");
        assert_eq!(notice.action, None);
        tr.start_timer(P1, None).await.unwrap();
        assert!(!is_running(&tr));
        assert_eq!(h.api.upsert_entry.count(), 0);
        assert_eq!(notice_kinds(&tr), [NoticeKind::CompanySuspended]);
        // A state, not a message: it can't be dismissed.
        tr.dismiss_notice("company_suspended");
        assert_eq!(notice_kinds(&tr), [NoticeKind::CompanySuspended]);
        tr.set_locale(Locale::En);
        let notice = &tr.view().notices[0];
        assert_eq!((notice.title.as_str(), notice.text.as_str()), ("Account suspended", EN_SUSPENDED));

        // Read-only instead of suspended: the notice follows; then active again: it goes.
        give(&h.api.me, with_status(CompanyStatus::ReadOnly));
        h.time.advance(10 * MIN).await;
        assert_eq!(notice_kinds(&tr), [NoticeKind::CompanyReadOnly]);
        give(&h.api.me, sara());
        h.time.advance(10 * MIN).await;
        assert_eq!(tr.view().notices, []);
        tr.start_timer(P1, None).await.unwrap();
        assert!(is_running(&tr));
    });
}

#[test]
fn read_only_notices_cannot_be_dismissed_either() {
    scenario(async |h| {
        give(&h.api.me, sara_with(|me| me.company.status = CompanyStatus::ReadOnly));
        let tr = h.boot().await;
        tr.dismiss_notice("company_read_only");
        assert_eq!(notice_kinds(&tr), [NoticeKind::CompanyReadOnly]);
    });
}

#[test]
fn sign_in_errors_carry_a_code_suspended_unconfirmed_offline() {
    scenario(async |h| {
        let tr = h.start().await;
        refuse_once(&h.api.device_code, api_error(403, "company_suspended"));
        assert_eq!(h.sign_in_as(&tr, SARA).await, failure(BridgeErrorCode::Suspended, EN_SUSPENDED));
        refuse_once(&h.api.device_code, api_error(401, "unauthorized"));
        assert_eq!(code(h.sign_in_as(&tr, SARA).await), BridgeErrorCode::Unauthorized);
        refuse_once(&h.api.device_code, offline());
        assert_eq!(
            h.sign_in_as(&tr, SARA).await,
            failure(BridgeErrorCode::Offline, "Can't reach the Quart server. Check your connection and try again.")
        );
        assert!(!tr.view().signed_in);
    });
}

#[test]
fn the_seller_contact_comes_from_the_build() {
    scenario(async |h| {
        let tr = h.start_with(TrackerDeps { seller_contact: "ventes@quart.tn".into(), ..h.deps() }).await;
        refuse_once(&h.api.device_code, api_error(403, "company_suspended"));
        assert!(h.sign_in_as(&tr, SARA).await.unwrap_err().error.contains("ventes@quart.tn"));
        assert_eq!(tr.view().seller_contact, "ventes@quart.tn");
    });
}

#[test]
fn the_thumbnail_of_a_known_screenshot_is_fetched_once_as_a_data_url() {
    let shot = |id: &str, start: &str, taken: &str, link: &str| ScreenshotDto {
        id: id.into(),
        block_start: iso(start),
        taken_at: iso(taken),
        blurred: false,
        thumb_url: link.into(),
        deletable: true,
    };
    scenario(async |h| {
        h.images.0.answer(|_| Ok(FetchedImage { content_type: "image/webp".into(), bytes: vec![1, 2, 3] }));
        give(&h.api.list_screenshots, vec![shot(S1, "08:50:00", "08:55:00", "https://store.test/thumb?sig=1")]);
        let tr = h.start().await;
        assert_eq!(tr.shot_thumb(S1).await, None); // signed out: nothing
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        h.settle().await;
        assert_eq!(tr.shot_thumb(S1).await.as_deref(), Some("data:image/webp;base64,AQID"));
        assert_eq!(tr.shot_thumb(S1).await.as_deref(), Some("data:image/webp;base64,AQID"));
        assert_eq!(h.images.0.calls(), ["https://store.test/thumb?sig=1"]);
        assert_eq!(tr.shot_thumb(E9).await, None);

        // Anything but an image is refused.
        h.images.0.once(|_| Ok(FetchedImage { content_type: "text/html".into(), bytes: vec![60] }));
        give(&h.api.list_screenshots, vec![shot(E9, "08:40:00", "08:45:00", "https://store.test/x")]);
        h.time.advance(MIN).await;
        assert_eq!(tr.shot_thumb(E9).await, None);
        // It was asked for: the refusal is about what came back.
        assert_eq!(h.images.0.count(), 2);

        // Never over plain http: anyone on the way would see the screen.
        give(&h.api.list_screenshots, vec![shot(U1, "08:30:00", "08:35:00", "http://store.test/x")]);
        h.time.advance(MIN).await;
        assert_eq!(tr.shot_thumb(U1).await, None);
        assert_eq!(h.images.0.count(), 2);
    });
}

#[test]
fn the_web_dashboard_opens_the_server_in_the_browser() {
    scenario(async |h| {
        let server = Rc::new(ServerSetting::new("https://quart.example.com"));
        let tr = h.start_with(TrackerDeps { server, ..h.deps() }).await;
        tr.open_web_dashboard();
        h.settle().await;
        assert_eq!(*h.opened.borrow(), ["https://quart.example.com/"]);
    });
}

/// From `the bridge maps the window controls to the window, the rest to the tracker`: the window's
/// own controls are the app's now, and never reach the tracker.
#[test]
fn the_server_address_is_refused_while_signed_in() {
    scenario(async |h| {
        let tr = h.boot().await;
        assert_eq!(code(tr.set_server_url(Some("https://a.example.com")).await), BridgeErrorCode::SignedIn);
    });
}
