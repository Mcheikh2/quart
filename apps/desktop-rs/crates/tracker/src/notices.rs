//! What the person is told, and the macOS permissions one of the notices asks for.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use quart_core::bridge::AppNotice;
pub(crate) use quart_core::bridge::NoticeKind as Notice;
use quart_core::i18n::{Locale, t};
use quart_core::ports::PermissionKind;
use quart_core::timer_state::OtherDevice;

use crate::Tracker;

const MAC_SETTINGS: &str = "x-apple.systempreferences:com.apple.preference.security";

#[derive(Default)]
pub(crate) struct Notices {
    /// Oldest first, each kind once.
    shown: RefCell<Vec<Notice>>,
    /// How many changes the notice of refused ones counts.
    dropped: Cell<usize>,
    other_device: Cell<Option<OtherDevice>>,
    mac_missing: RefCell<Vec<PermissionKind>>,
}

impl Notices {
    fn add(&self, notice: Notice) {
        if !self.has(notice) {
            self.shown.borrow_mut().push(notice);
        }
    }

    /// Whether one of them was shown.
    fn remove(&self, gone: &[Notice]) -> bool {
        let mut shown = self.shown.borrow_mut();
        let before = shown.len();
        shown.retain(|notice| !gone.contains(notice));
        shown.len() != before
    }

    fn has(&self, notice: Notice) -> bool {
        self.shown.borrow().contains(&notice)
    }

    /// The one shown under this id.
    fn find(&self, id: &str) -> Option<Notice> {
        self.shown.borrow().iter().copied().find(|notice| id_of(*notice) == id)
    }

    pub fn clear(&self) {
        self.shown.borrow_mut().clear();
    }

    /// As the window shows them: a title and one sentence, in the view's language.
    pub fn views(&self, locale: Locale, seller_contact: &str) -> Vec<AppNotice> {
        self.shown.borrow().iter().map(|notice| self.view_of(*notice, locale, seller_contact)).collect()
    }

    fn view_of(&self, notice: Notice, locale: Locale, seller_contact: &str) -> AppNotice {
        let text = |key: &str| t(locale, key, &[]);
        let plain = |name: &str| (text(&format!("desktop.notice.{name}.title")), text(&format!("desktop.notice.{name}.body")));
        let mut action = None;
        let (title, text) = match notice {
            Notice::OtherDevice => {
                let elsewhere = self.other_device.get() == Some(OtherDevice::Elsewhere);
                let body = if elsewhere { "elsewhere" } else { "body" };
                (text("desktop.notice.otherDevice.title"), text(&format!("desktop.notice.otherDevice.{body}")))
            }
            Notice::CompanyReadOnly => plain("companyReadOnly"),
            Notice::CompanySuspended => {
                (text("desktop.notice.companySuspended.title"), t(locale, "company.suspended", &[("email", &seller_contact)]))
            }
            Notice::SignedOut => plain("signedOut"),
            Notice::Dropped => {
                let count = self.dropped.get();
                let form = if count == 1 { "one" } else { "many" };
                (
                    t(locale, &format!("desktop.notice.dropped.title.{form}"), &[("count", &count)]),
                    text(&format!("desktop.notice.dropped.body.{form}")),
                )
            }
            Notice::StopRejected => plain("stopRejected"),
            Notice::OutboxCorrupt => plain("outboxCorrupt"),
            Notice::CaptureFailed => plain("captureFailed"),
            Notice::AccountBusy => plain("accountBusy"),
            Notice::MacPermissions => {
                action = Some(text("desktop.notice.openSettings"));
                let body = match self.mac_missing.borrow()[..] {
                    [_, _, ..] => "both",
                    [PermissionKind::Input] => "input",
                    _ => "screen",
                };
                (text("desktop.notice.macPermissions.title"), text(&format!("desktop.notice.macPermissions.{body}")))
            }
        };
        AppNotice { id: id_of(notice).to_owned(), kind: notice, title, text, action }
    }
}

/// Each kind is shown once: its name is the notice's id.
fn id_of(notice: Notice) -> &'static str {
    match notice {
        Notice::OtherDevice => "other_device",
        Notice::StopRejected => "stop_rejected",
        Notice::OutboxCorrupt => "outbox_corrupt",
        Notice::CaptureFailed => "capture_failed",
        Notice::AccountBusy => "account_busy",
        Notice::MacPermissions => "mac_permissions",
        Notice::CompanyReadOnly => "company_read_only",
        Notice::CompanySuspended => "company_suspended",
        Notice::SignedOut => "signed_out",
        Notice::Dropped => "dropped",
    }
}

/// The System Settings page of a permission.
fn mac_settings_url(missing: Option<PermissionKind>) -> String {
    let page = match missing {
        Some(PermissionKind::Input) => "Privacy_Accessibility",
        Some(PermissionKind::Screen) | None => "Privacy_ScreenCapture",
    };
    format!("{MAC_SETTINGS}?{page}")
}

impl Tracker {
    pub(crate) fn add_notice(self: &Rc<Self>, notice: Notice) {
        self.notices.add(notice);
        self.emit_view();
    }

    /// The server refused `count` more changes for good.
    pub(crate) fn add_dropped(self: &Rc<Self>, count: usize) {
        let before = if self.notices.has(Notice::Dropped) { self.notices.dropped.get() } else { 0 };
        self.notices.dropped.set(before + count);
        self.add_notice(Notice::Dropped);
    }

    /// "Stopped here" is the more specific news: it replaces an "elsewhere" notice, never the
    /// reverse.
    pub(crate) fn show_other_device(self: &Rc<Self>, which: OtherDevice) {
        let shown = self.notices.other_device.get().filter(|_| self.notices.has(Notice::OtherDevice));
        if shown == Some(OtherDevice::StoppedHere) || shown == Some(which) {
            return;
        }
        self.notices.other_device.set(Some(which));
        self.add_notice(Notice::OtherDevice);
    }

    pub(crate) fn remove_notices(self: &Rc<Self>, gone: &[Notice]) {
        if self.notices.remove(gone) {
            self.emit_view();
        }
    }

    /// A notice that states a fact stays for as long as the fact.
    pub(crate) fn dismiss(self: &Rc<Self>, id: &str) {
        let Some(notice) = self.notices.find(id) else { return };
        if matches!(notice, Notice::CompanyReadOnly | Notice::CompanySuspended | Notice::MacPermissions) {
            return;
        }
        if notice == Notice::CaptureFailed {
            self.shots.notice_muted.set(true);
        }
        self.remove_notices(&[notice]);
    }

    /* ---------- macOS permissions ---------- */

    /// True when a start must be refused. `announce` adds the notice; granted permissions always
    /// remove it.
    pub(crate) fn permissions_missing(self: &Rc<Self>, announce: bool) -> bool {
        let Some(permissions) = &self.deps.permissions else {
            return false;
        };
        let missing = match permissions.missing() {
            Ok(missing) => missing,
            Err(e) => {
                // Unreadable permissions must not lock the person out of tracking.
                self.log(&format!("Could not read the macOS permissions: {e}"));
                return false;
            }
        };
        let granted = missing.is_empty();
        self.notices.mac_missing.replace(missing);
        if granted {
            self.remove_notices(&[Notice::MacPermissions]);
        } else if announce {
            self.add_notice(Notice::MacPermissions);
        } else {
            self.emit_view();
        }
        !granted
    }

    pub(crate) fn recheck_mac_permissions(self: &Rc<Self>) {
        if !self.disposed.get() && self.notices.has(Notice::MacPermissions) {
            self.permissions_missing(false);
        }
    }

    /// Only the permission notice has a button: it opens the settings page still to be visited.
    pub(crate) fn run_action_of(&self, id: &str) {
        if self.notices.find(id) != Some(Notice::MacPermissions) {
            return;
        }
        let missing = self.notices.mac_missing.borrow().first().copied();
        if let Err(e) = (self.deps.open_url)(&mac_settings_url(missing)) {
            self.log(&format!("Could not open System Settings: {e}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [Notice; 10] = [
        Notice::OtherDevice,
        Notice::StopRejected,
        Notice::OutboxCorrupt,
        Notice::CaptureFailed,
        Notice::AccountBusy,
        Notice::MacPermissions,
        Notice::CompanyReadOnly,
        Notice::CompanySuspended,
        Notice::SignedOut,
        Notice::Dropped,
    ];

    #[test]
    fn every_notice_has_its_texts_and_the_id_the_window_knows() {
        let notices = Notices::default();
        ALL.iter().for_each(|notice| notices.add(*notice));
        notices.add(Notice::Dropped);
        for locale in [Locale::Fr, Locale::En] {
            let views = notices.views(locale, "help@example.test");
            assert_eq!(views.len(), ALL.len());
            for view in views {
                assert_eq!(serde_json::json!(view.kind), view.id);
                assert!(!view.title.is_empty() && !view.text.is_empty());
                assert!(!view.title.contains(['{', '}']) && !view.text.contains(['{', '}']), "{view:?}");
                assert_eq!(view.action.is_some(), view.kind == Notice::MacPermissions);
                assert_eq!(view.text.contains("help@example.test"), view.kind == Notice::CompanySuspended);
            }
        }
    }

    #[test]
    fn one_refused_change_is_said_in_the_singular() {
        let notices = Notices::default();
        notices.add(Notice::Dropped);
        notices.dropped.set(1);
        assert_eq!(notices.views(Locale::En, "")[0].title, "1 change refused");
        notices.dropped.set(4);
        assert_eq!(notices.views(Locale::En, "")[0].title, "4 changes refused");
    }

    #[test]
    fn the_permission_notice_names_what_is_missing() {
        let notices = Notices::default();
        notices.add(Notice::MacPermissions);
        let mut said = Vec::new();
        for missing in
            [vec![PermissionKind::Screen], vec![PermissionKind::Input], vec![PermissionKind::Screen, PermissionKind::Input]]
        {
            let page = mac_settings_url(missing.first().copied());
            notices.mac_missing.replace(missing);
            said.push((notices.views(Locale::En, "").remove(0).text, page));
        }
        assert!(said[0].0.contains("Screen Recording") && said[0].1.ends_with("?Privacy_ScreenCapture"));
        assert!(said[1].0.contains("Accessibility") && said[1].1.ends_with("?Privacy_Accessibility"));
        assert!(said[2].0.contains("Screen Recording and Accessibility") && said[2].1.ends_with("?Privacy_ScreenCapture"));
    }
}
