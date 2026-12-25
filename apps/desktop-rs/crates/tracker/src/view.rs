//! What the window shows: the whole view of the app, built from the tracker's state.

use std::cell::{Cell, RefCell};
use std::fmt::Display;
use std::rc::Rc;

use quart_core::bridge::{AppView, BridgeErrorCode, BridgeFailure, IdlePromptView, ViewCompany, ViewToday, ViewUser, ViewWeek};
use quart_core::config::DEFAULT_SELLER_CONTACT;
use quart_core::i18n::{Locale, t};
use quart_core::ids::same_id;
use quart_core::schedule::Guard;
use quart_core::server_url::secure_url;
use quart_core::time::iso;

use crate::Tracker;
use crate::cache::SessionCache;

type Listener = Rc<dyn Fn(&AppView)>;

#[derive(Default)]
pub(crate) struct ViewState {
    pub listeners: Rc<RefCell<Vec<(u64, Listener)>>>,
    last_listener: Cell<u64>,
    /// A new view goes out at the end of this turn.
    queued: Cell<bool>,
}

impl ViewState {
    pub fn add_listener(&self, listener: Listener) -> Guard {
        let id = self.last_listener.get() + 1;
        self.last_listener.set(id);
        self.listeners.borrow_mut().push((id, listener));
        let listeners = Rc::downgrade(&self.listeners);
        Guard::new(move || {
            if let Some(listeners) = listeners.upgrade() {
                listeners.borrow_mut().retain(|(other, _)| *other != id);
            }
        })
    }
}

/// Signed in, only the person's own choice counts; signed out, the last choice made here.
fn locale_of(cache: &SessionCache, signed_in: bool, system: Locale) -> Locale {
    let mine = !signed_in
        || match (&cache.locale_for, &cache.user_id) {
            (None, _) => true,
            (Some(chosen_by), Some(user)) => same_id(chosen_by, user),
            (Some(_), None) => false,
        };
    let chosen = cache.locale.filter(|_| mine);
    chosen.or_else(|| cache.me.as_ref().map(|me| me.user.locale)).unwrap_or(system)
}

impl Tracker {
    pub(crate) fn build_view(&self) -> AppView {
        let now = self.now();
        let locale = self.locale();
        let signed_in = self.account.signed_in.get();
        let cache = self.cache.borrow().clone();
        let me = cache.me.filter(|_| signed_in);
        let (user, company, projects) = match me {
            Some(me) => (
                Some(ViewUser { name: me.user.name, email: me.user.email, locale }),
                Some(ViewCompany { name: me.company.name, status: me.company.status, tracking: me.company.tracking }),
                me.projects,
            ),
            None => (None, None, Vec::new()),
        };
        let timer = self.timer_state();
        let ((today, week), live) =
            if signed_in { (self.totals.worked(), self.totals.live_seconds(now, &timer)) } else { ((0, 0), 0) };
        let last_shot = self.shots.latest().filter(|_| signed_in);
        let last_stop = cache.last_stop;
        AppView {
            signed_in,
            browser_sign_in: self.account.browser_open.get(),
            locale,
            platform: self.deps.platform,
            user,
            company,
            projects,
            timer,
            today: ViewToday { worked_seconds: today + live, activity: self.recent_activity(now) },
            week: ViewWeek { worked_seconds: week + live },
            last_shot_displays: last_shot.as_ref().and_then(|shot| self.shots.displays_of(&shot.id)),
            last_shot,
            idle_prompt: self.prompt().map(|p| IdlePromptView { idle_since: iso(p.idle_since) }),
            notices: self.notices.views(locale, self.seller_contact()),
            online: self.reach.online.get(),
            pending: self.queued(),
            last_sync_at: self.reach.last_sync_at.get().filter(|_| signed_in).map(iso),
            persistent_session: self.deps.tokens.persistent(),
            server_url: self.deps.server.url(),
            default_server_url: self.deps.server.default_url().to_owned(),
            last_stop_by_status: last_stop.as_ref().is_some_and(|stop| stop.by_status),
            last_stopped_at: last_stop.map(|stop| stop.at),
            last_selection: cache.last_selection,
            seller_contact: self.seller_contact().to_owned(),
        }
    }

    /// Sends the new view to the window once this turn's changes are all made.
    pub(crate) fn emit_view(self: &Rc<Self>) {
        if self.disposed.get() || self.view.listeners.borrow().is_empty() || self.view.queued.replace(true) {
            return;
        }
        let this = self.clone();
        drop(self.tasks.start(async move {
            this.view.queued.set(false);
            if this.disposed.get() {
                return;
            }
            let view = this.build_view();
            let listeners = this.view.listeners.borrow().clone();
            for (_, listener) in listeners {
                listener(&view);
            }
        }));
    }

    pub(crate) fn locale(&self) -> Locale {
        locale_of(&self.cache.borrow(), self.account.signed_in.get(), self.deps.system_locale)
    }

    pub(crate) fn text(&self, key: &str, vars: &[(&str, &dyn Display)]) -> String {
        t(self.locale(), key, vars)
    }

    pub(crate) fn failure(&self, key: &str, code: BridgeErrorCode) -> BridgeFailure {
        BridgeFailure { error: self.text(key, &[]), code }
    }

    pub(crate) fn seller_contact(&self) -> &str {
        match self.deps.seller_contact.trim() {
            "" => DEFAULT_SELLER_CONTACT,
            contact => contact,
        }
    }

    /// Opens the current server's web app in the person's browser.
    pub(crate) fn open_web(&self) {
        let Some(url) = secure_url(&self.deps.server.url()) else {
            return;
        };
        if let Err(e) = (self.deps.open_url)(url.as_str()) {
            self.log(&format!("Could not open the web app: {e}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cache(locale: Option<Locale>, locale_for: Option<&str>) -> SessionCache {
        let me = serde_json::json!({
            "user": { "id": "U1", "name": "Ada", "email": "ada@example.test", "locale": "fr" },
            "company": {
                "name": "Acme", "status": "active",
                "tracking": { "screenshotsPer10Min": 1, "blurScreenshots": false, "idleMinutes": 5, "trackWindowTitles": false },
            },
            "projects": [],
        });
        SessionCache {
            user_id: Some("u1".into()),
            me: Some(serde_json::from_value(me).unwrap()),
            locale,
            locale_for: locale_for.map(str::to_owned),
            ..SessionCache::default()
        }
    }

    #[test]
    fn the_language_is_the_persons_own() {
        use Locale::{En, Fr};
        // Signed in: their choice, or one made before anyone was known, else their account's.
        assert_eq!(locale_of(&cache(Some(En), Some("U1")), true, En), En);
        assert_eq!(locale_of(&cache(Some(En), None), true, En), En);
        assert_eq!(locale_of(&cache(Some(En), Some("someone else")), true, En), Fr);
        assert_eq!(locale_of(&cache(None, None), true, En), Fr);
        // Signed out: the last choice made here, whoever made it.
        assert_eq!(locale_of(&cache(Some(En), Some("someone else")), false, Fr), En);
        assert_eq!(locale_of(&SessionCache::default(), false, En), En);
    }

    #[test]
    fn a_listener_is_gone_with_its_guard() {
        let view = ViewState::default();
        let first = view.add_listener(Rc::new(|_| {}));
        let second = view.add_listener(Rc::new(|_| {}));
        drop(first);
        assert_eq!(view.listeners.borrow().len(), 1);
        drop(view);
        drop(second);
    }
}
