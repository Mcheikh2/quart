//! The company's settings, refreshed every 10 minutes, and whether it may track at all.
//!
//! A change applies from the next 10-minute block, so one block follows one set of rules. What
//! protects privacy (no titles, blur, fewer screenshots) applies at once.

use std::cell::{Cell, RefCell};
use std::rc::Rc;

use quart_core::api::{CompanyStatus, MeResponse, TrackingSettings};
use quart_core::ids::same_id;
use quart_core::time::{MINUTE_MS, Ms};
use quart_tracking::TimerError;

use crate::Tracker;
use crate::notices::Notice;

const DEFAULT_IDLE_MINUTES: f64 = 5.0;

/// Until the company's settings are known nothing is captured and titles are never read.
const SAFE: TrackingSettings = TrackingSettings {
    screenshots_per_10_min: 0,
    blur_screenshots: true,
    idle_minutes: DEFAULT_IDLE_MINUTES,
    track_window_titles: false,
    track_full_urls: false,
};

pub(crate) struct Company {
    /// The settings as last fetched.
    pub latest: RefCell<TrackingSettings>,
    /// The settings of the current block.
    pub active: RefCell<TrackingSettings>,
    pub active_block: Cell<Option<Ms>>,
    /// Set while the company's status stops the timer, so the stop says so.
    pub stopping_timer: Cell<bool>,
}

impl Default for Company {
    fn default() -> Self {
        Self {
            latest: RefCell::new(SAFE),
            active: RefCell::new(SAFE),
            active_block: Cell::default(),
            stopping_timer: Cell::default(),
        }
    }
}

impl Company {
    pub fn include_title(&self) -> bool {
        self.active.borrow().track_window_titles && self.latest.borrow().track_window_titles
    }

    pub fn blur(&self) -> bool {
        self.active.borrow().blur_screenshots || self.latest.borrow().blur_screenshots
    }

    pub fn shot_cap(&self) -> u8 {
        self.active.borrow().screenshots_per_10_min.min(self.latest.borrow().screenshots_per_10_min)
    }
}

/// How long without input is idle: 1 to 60 minutes.
fn idle_ms(minutes: f64) -> Ms {
    let minutes = if minutes.is_finite() { minutes } else { DEFAULT_IDLE_MINUTES };
    (minutes.clamp(1.0, 60.0) * MINUTE_MS as f64) as Ms
}

/// The notice of a company that can't track: suspended by the seller, or read-only.
fn status_notice(me: Option<&MeResponse>) -> Notice {
    match me.map(|me| me.company.status) {
        Some(CompanyStatus::Suspended) => Notice::CompanySuspended,
        _ => Notice::CompanyReadOnly,
    }
}

impl Tracker {
    pub(crate) fn idle_ms(&self) -> Ms {
        idle_ms(self.company.active.borrow().idle_minutes)
    }

    /// The notice of the company's status, as last known.
    pub(crate) fn company_notice(&self) -> Notice {
        status_notice(self.cache.borrow().me.as_ref())
    }

    pub(crate) async fn refresh_me(self: Rc<Self>) {
        if !self.account.signed_in.get() {
            return;
        }
        let epoch = self.account.epoch.get();
        let me = match self.net.me().await {
            Ok(me) => me,
            Err(e) => return self.on_request_error(&e, "Settings refresh failed", epoch),
        };
        // The previous person's projects and settings never reach the next one.
        if epoch != self.account.epoch.get() || !self.account.signed_in.get() {
            return;
        }
        let owner = self.cache.borrow().user_id.clone();
        if owner.is_some_and(|owner| !same_id(&owner, &me.user.id)) {
            // Nothing the app does leaves this (a data folder copied, or put back by hand). At launch
            // this comes before anything is sent, and the next sign-in settles whose changes are whose.
            self.log("The saved key is another person's than the queue: signed out");
            return self.bg_try(self.clone().on_signed_out_by_server(epoch));
        }
        // The key says who this is, had the session file been lost.
        self.own_queue(&me.user.id);
        self.update_cache(|cache| cache.set_person(&me));
        self.apply_me(&me);
        if me.company.status.is_frozen()
            && let Err(e) = self.clone().on_read_only().await
        {
            self.log(&format!("Settings refresh failed: {e}"));
        }
    }

    pub(crate) fn apply_me(self: &Rc<Self>, me: &MeResponse) {
        let settings = &me.company.tracking;
        self.company.latest.replace(settings.clone());
        if self.company.active_block.get().is_none() {
            self.company.active.replace(settings.clone());
            self.sensing.idle.borrow_mut().set_idle_minutes(settings.idle_minutes);
        }
        if self.account.read_only.get() {
            if me.company.status.is_frozen() {
                // Read-only became suspended, or the other way round.
                self.show_company_notice(status_notice(Some(me)));
            } else {
                self.account.read_only.set(false);
                self.remove_notices(&[Notice::CompanyReadOnly, Notice::CompanySuspended]);
                if let Some(session) = self.session() {
                    session.engine.resume();
                    session.engine.wake();
                }
                self.bg(self.pump_sync());
            }
        }
        self.emit_view();
    }

    /// The company can't track any more: read-only, or suspended by the seller (whose writes the
    /// server also refuses as `company_read_only`; `/me` tells the two apart). Stops the timer.
    pub(crate) async fn on_read_only(self: Rc<Self>) -> Result<(), TimerError> {
        if !self.account.signed_in.get() {
            return Ok(());
        }
        self.account.read_only.set(true);
        self.show_company_notice(self.company_notice());
        self.company.stopping_timer.set(true);
        let stopped = self.stop_timer().await;
        self.company.stopping_timer.set(false);
        stopped?;
        self.emit_view();
        Ok(())
    }

    /// One company notice at a time: read-only or suspended.
    fn show_company_notice(self: &Rc<Self>, notice: Notice) {
        for other in [Notice::CompanyReadOnly, Notice::CompanySuspended] {
            if other != notice {
                self.remove_notices(&[other]);
            }
        }
        self.add_notice(notice);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_time_is_between_one_minute_and_an_hour() {
        assert_eq!(idle_ms(5.0), 5 * MINUTE_MS);
        assert_eq!(idle_ms(0.0), MINUTE_MS);
        assert_eq!(idle_ms(600.0), 60 * MINUTE_MS);
        assert_eq!(idle_ms(f64::NAN), 5 * MINUTE_MS);
    }

    #[test]
    fn privacy_applies_at_once_and_the_rest_from_the_next_block() {
        let company = Company::default();
        assert!(!company.include_title() && company.blur());
        assert_eq!(company.shot_cap(), 0);
        let open = TrackingSettings { screenshots_per_10_min: 3, blur_screenshots: false, track_window_titles: true, ..SAFE };
        company.latest.replace(open.clone());
        assert!(!company.include_title() && company.blur());
        company.active.replace(open.clone());
        assert!(company.include_title() && !company.blur());
        assert_eq!(company.shot_cap(), 3);
        company.latest.replace(TrackingSettings { screenshots_per_10_min: 1, blur_screenshots: true, ..SAFE });
        assert!(!company.include_title() && company.blur());
        assert_eq!(company.shot_cap(), 1);
    }
}
