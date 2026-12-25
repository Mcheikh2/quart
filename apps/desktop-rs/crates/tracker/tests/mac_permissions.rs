//! `Tracker: macOS permissions` (tracker.test.ts).

mod common;

use std::rc::Rc;

use common::*;
use quart_core::api::Platform;
use quart_core::bridge::NoticeKind;
use quart_core::i18n::Locale;
use quart_core::ports::{PermissionKind, PowerEvent};
use quart_tracker::{Tracker, TrackerDeps};

const SCREEN_PANE: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
const INPUT_PANE: &str = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

/// A signed-in tracker on a Mac that refuses `missing`, with a data folder of its own.
async fn boot_mac(h: &Harness, folder: &str, missing: &[PermissionKind]) -> (Rc<Tracker>, Rc<FakePermissions>) {
    h.tokens.set(None);
    let permissions = Rc::new(FakePermissions::without(missing));
    let deps = TrackerDeps {
        data_dir: h.dir.join(folder),
        platform: Platform::Macos,
        permissions: Some(permissions.clone()),
        ..h.deps()
    };
    (h.boot_with(deps).await, permissions)
}

#[test]
fn where_nothing_is_missing_the_timer_starts_without_a_notice() {
    scenario(async |h| {
        let deps = TrackerDeps { permissions: Some(Rc::new(FakePermissions::default())), ..h.deps() };
        let tr = h.boot_with(deps).await;
        tr.start_timer(P1, None).await.unwrap();
        assert!(is_running(&tr));
        assert_eq!(tr.view().notices, []);
    });
}

#[test]
fn without_permissions_to_read_as_on_windows_the_timer_just_starts() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        assert!(is_running(&tr));
        assert_eq!(tr.view().notices, []);
    });
}

#[test]
fn a_missing_permission_blocks_a_start_with_a_notice_that_opens_the_right_pane() {
    scenario(async |h| {
        let (tr, _) = boot_mac(&h, "mac", &[PermissionKind::Screen]).await;
        tr.start_timer(P1, None).await.unwrap();
        assert!(!is_running(&tr));
        assert_eq!(h.hook.starts(), 0);
        let notice = tr.view().notices[0].clone();
        assert_eq!((notice.kind, notice.action.as_deref()), (NoticeKind::MacPermissions, Some("Ouvrir les réglages")));
        assert!(notice.text.to_lowercase().contains("enregistrement de l'écran"));
        tr.run_notice_action(&notice.id);
        h.settle().await;
        assert_eq!(*h.opened.borrow(), [SCREEN_PANE]);
        tr.set_locale(Locale::En);
        assert_eq!(tr.view().notices[0].action.as_deref(), Some("Open settings"));
    });
}

#[test]
fn the_notice_points_at_accessibility_when_only_input_is_missing_and_names_both_when_both_are() {
    scenario(async |h| {
        let (a, _) = boot_mac(&h, "mac-a", &[PermissionKind::Input]).await;
        a.start_timer(P1, None).await.unwrap();
        a.run_notice_action("mac_permissions");
        h.settle().await;
        assert_eq!(*h.opened.borrow(), [INPUT_PANE]);
        let (b, _) = boot_mac(&h, "mac-b", &[PermissionKind::Screen, PermissionKind::Input]).await;
        b.start_timer(P1, None).await.unwrap();
        let text = b.view().notices[0].text.to_lowercase();
        assert!(text.contains("accessibilité") && text.contains("écran"), "{text}");
    });
}

#[test]
fn with_everything_granted_the_timer_starts() {
    scenario(async |h| {
        let (tr, _) = boot_mac(&h, "mac", &[]).await;
        tr.start_timer(P1, None).await.unwrap();
        assert!(is_running(&tr));
        assert_eq!(tr.view().notices, []);
    });
}

#[test]
fn the_permissions_are_read_again_when_the_app_regains_focus_which_clears_the_notice() {
    scenario(async |h| {
        let (tr, permissions) = boot_mac(&h, "mac", &[PermissionKind::Screen, PermissionKind::Input]).await;
        tr.start_timer(P1, None).await.unwrap();
        assert_eq!(tr.view().notices.len(), 1);
        permissions.grant_all();
        tr.recheck_permissions();
        assert_eq!(tr.view().notices, []);
        tr.start_timer(P1, None).await.unwrap();
        assert!(is_running(&tr));
    });
}

#[test]
fn the_permissions_are_read_again_when_the_machine_resumes_from_sleep() {
    scenario(async |h| {
        let (tr, permissions) = boot_mac(&h, "mac", &[PermissionKind::Screen]).await;
        tr.start_timer(P1, None).await.unwrap();
        assert_eq!(tr.view().notices.len(), 1);
        permissions.grant_all();
        h.power.send(PowerEvent::Resume);
        assert_eq!(tr.view().notices, []);
    });
}

#[test]
fn reading_them_again_adds_no_notice_when_the_person_never_tried_to_start() {
    scenario(async |h| {
        let (tr, _) = boot_mac(&h, "mac", &[PermissionKind::Screen, PermissionKind::Input]).await;
        tr.recheck_permissions();
        assert_eq!(tr.view().notices, []);
    });
}
