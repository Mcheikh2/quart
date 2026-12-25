//! Signing in through the browser: `sign-in-flow.test.ts`, rewritten for spec §4. The server is asked
//! first, the browser gives a single-use code, and the code is traded for a device key.

mod common;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use common::*;
use quart_core::api::{DeviceInfo, DeviceLoginResponse, Platform};
use quart_core::bridge::{BridgeErrorCode, BridgeResult, NoticeKind};
use quart_core::i18n::Locale;
use quart_core::ports::SignInStop;
use quart_core::server_url::ServerSetting;
use quart_core::task::LocalFuture;
use quart_core::testing::Gate;
use quart_tracker::{Tracker, TrackerDeps};

const EN_GENERIC: &str = "Something went wrong. Try again.";
const EN_OFFLINE: &str = "Can't reach the Quart server. Check your connection and try again.";

/// The person gave up: nothing to say.
fn given_up() -> BridgeResult {
    failure(BridgeErrorCode::Cancelled, "")
}

/// A sign-in whose page stays open in the browser until the gate opens; then Sara approves it.
async fn waiting_for_the_browser(h: &Harness, tr: &Rc<Tracker>) -> (Gate, LocalFuture<BridgeResult>) {
    let gate = Gate::default();
    h.browser.approves_after(&gate, 1, SARA);
    let signing_in = tr.sign_in();
    wait_for("the browser", || h.browser.is_waiting()).await;
    (gate, signing_in)
}

/// The codes traded for a key so far.
fn codes(h: &Harness) -> Vec<String> {
    h.api.device_code.calls().into_iter().map(|r| r.code).collect()
}

fn assert_nothing_was_connected(h: &Harness, tr: &Rc<Tracker>) {
    assert_eq!(h.api.device_code.count(), 0);
    assert!(h.tokens.saved.borrow().is_empty());
    assert_eq!(h.tokens.value(), None);
    let view = tr.view();
    assert!(!view.signed_in && !view.browser_sign_in);
    assert_eq!(view.notices, []);
}

/* ---------- a code traded for a device key ---------- */

#[test]
fn a_sign_in_asks_the_server_then_the_browser_trades_the_code_and_keeps_the_key() {
    scenario(async |h| {
        let tr = h.start().await;
        let steps: Rc<RefCell<Vec<&str>>> = Rc::default();
        let (pinged, asked, traded) = (steps.clone(), steps.clone(), steps.clone());
        h.api.ping.once(move |()| {
            pinged.borrow_mut().push("ping");
            Ok(())
        });
        h.browser.request.once(move |_| {
            asked.borrow_mut().push("browser");
            Ok(grant(1, SARA))
        });
        h.api.device_code.once(move |_| {
            traded.borrow_mut().push("code");
            Ok(DeviceLoginResponse { token: "tok-sara@demo.quart".into(), me: sara() })
        });
        assert_eq!(tr.sign_in().await, Ok(()));
        h.settle().await;

        assert_eq!(*steps.borrow(), ["ping", "browser", "code"]);
        assert_eq!(h.browser.request.calls(), [DeviceInfo { device_name: "PC-SARA".into(), platform: Platform::Windows }]);
        assert_eq!(h.api.device_code.calls(), [grant(1, SARA)]);
        assert_eq!(*h.tokens.saved.borrow(), ["tok-sara@demo.quart"]);
        assert_eq!(h.tokens.value().as_deref(), Some("tok-sara@demo.quart"));
        let view = tr.view();
        assert!(view.signed_in && !view.browser_sign_in);
        assert_eq!((view.user.unwrap().email.as_str(), view.company.unwrap().name.as_str()), (SARA, "Demo"));
        // The code, its verifier and the key are never kept anywhere the tracker writes.
        let written = h.written_text();
        assert!(written.contains(U1));
        assert!(!written.contains("grant-") && !written.contains("tok-"));

        // The device key alone works from here: a start syncs under it.
        tr.start_timer(P1, None).await.unwrap();
        h.settle().await;
        assert_eq!(h.server.entries.all().len(), 1);
    });
}

#[test]
fn a_sign_in_while_signed_in_is_refused_and_asks_nothing() {
    scenario(async |h| {
        let tr = h.boot().await;
        let pings = h.api.ping.count();
        tr.set_locale(Locale::En);
        assert_eq!(tr.sign_in().await, failure(BridgeErrorCode::Generic, "A session is already open."));
        assert_eq!((h.api.ping.count(), h.browser.request.count()), (pings, 1));
        assert!(tr.view().signed_in);
    });
}

#[test]
fn a_sign_in_before_the_tracker_started_is_refused() {
    scenario(async |h| {
        let tr = h.tracker(h.deps());
        assert_eq!(tr.sign_in().await, failure(BridgeErrorCode::Generic, EN_GENERIC));
        assert_eq!((h.api.ping.count(), h.browser.request.count()), (0, 0));
    });
}

#[test]
fn a_server_out_of_reach_is_said_at_once_and_the_browser_never_opens() {
    scenario(async |h| {
        let tr = h.start().await;
        refuse_once(&h.api.ping, offline());
        assert_eq!(tr.sign_in().await, failure(BridgeErrorCode::Offline, EN_OFFLINE));
        assert!(!tr.view().online);
        assert_eq!(h.browser.request.count(), 0);
        assert_nothing_was_connected(&h, &tr);
        // Back online, the next one works.
        assert_eq!(tr.sign_in().await, Ok(()));
        assert!(tr.view().signed_in);
    });
}

#[test]
fn the_view_says_the_browser_is_waited_for_only_while_it_is() {
    scenario(async |h| {
        let tr = h.start().await;
        let seen: Rc<RefCell<Vec<bool>>> = Rc::default();
        let shown = seen.clone();
        let _listening = tr.on_view(Rc::new(move |view| shown.borrow_mut().push(view.browser_sign_in)));
        let (answered, approved, traded) = (Gate::default(), Gate::default(), Gate::default());
        h.api.ping.once_async(answered.then(|()| Ok(())));
        h.browser.approves_after(&approved, 1, SARA);
        h.api
            .device_code
            .once_async(traded.then(|_| Ok(DeviceLoginResponse { token: "tok-sara@demo.quart".into(), me: sara() })));

        let signing_in = tr.sign_in();
        wait_for("the ping", || h.api.ping.count() == 1).await;
        assert!(!tr.view().browser_sign_in);
        assert_eq!(h.browser.request.count(), 0);
        answered.open();
        wait_for("the browser", || h.browser.is_waiting()).await;
        assert!(tr.view().browser_sign_in);
        assert!(!tr.view().signed_in);
        wait_for("the window told", || seen.borrow().last() == Some(&true)).await;
        approved.open();
        wait_for("the trade", || h.api.device_code.count() == 1).await;
        assert!(!tr.view().browser_sign_in);
        traded.open();
        assert_eq!(soon("the sign-in", signing_in).await, Ok(()));
        h.settle().await;
        assert!(tr.view().signed_in && !tr.view().browser_sign_in);
        assert_eq!(seen.borrow().last(), Some(&false));
    });
}

/* ---------- giving up ---------- */

#[test]
fn closing_the_sign_in_in_the_browser_is_no_error() {
    scenario(async |h| {
        let tr = h.start().await;
        h.browser.request.once(|_| Err(SignInStop::Cancelled));
        assert_eq!(tr.sign_in().await, given_up());
        assert_nothing_was_connected(&h, &tr);
    });
}

#[test]
fn cancelling_here_ends_the_wait_and_the_next_sign_in_works() {
    scenario(async |h| {
        let tr = h.start().await;
        let (_page, signing_in) = waiting_for_the_browser(&h, &tr).await;
        tr.cancel_sign_in();
        assert_eq!(soon("the cancelled sign-in", signing_in).await, given_up());
        assert_eq!(h.browser.cancelled.get(), 1);
        assert_nothing_was_connected(&h, &tr);

        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
        assert!(tr.view().signed_in);
    });
}

#[test]
fn the_page_can_be_opened_again_while_it_is_waited_for() {
    scenario(async |h| {
        let tr = h.start().await;
        let (page, signing_in) = waiting_for_the_browser(&h, &tr).await;
        tr.reopen_sign_in();
        assert_eq!(h.browser.reopened.get(), 1);
        // The same request goes on.
        assert!(tr.view().browser_sign_in);
        assert_eq!(h.browser.request.count(), 1);
        page.open();
        assert_eq!(soon("the sign-in", signing_in).await, Ok(()));
    });
}

/// The person cancels, then approves the page still open in the browser, for another account even:
/// that answer belongs to nothing.
#[test]
fn an_approval_that_comes_after_a_cancel_connects_nothing() {
    scenario(async |h| {
        let tr = h.start().await;
        let (page, signing_in) = waiting_for_the_browser(&h, &tr).await;
        tr.cancel_sign_in();
        page.open();
        assert_eq!(soon("the cancelled sign-in", signing_in).await, given_up());
        h.settle().await;
        assert_nothing_was_connected(&h, &tr);

        // The next sign-in uses its own page's answer, never the late one.
        h.browser.request.once(|_| Ok(grant(2, NOA)));
        give(&h.api.me, noa());
        assert_eq!(tr.sign_in().await, Ok(()));
        assert_eq!(codes(&h), ["grant-code-2:noa@demo.quart"]);
        assert_eq!(user_name(&tr.view()), Some("Noa"));
    });
}

/// The same, when the browser's answer was already on its way as the person pressed Cancel, so the
/// source gives it all the same.
#[test]
fn an_approval_that_crosses_a_cancel_connects_nothing() {
    scenario(async |h| {
        let tr = h.start().await;
        h.browser.answers_anyway.set(true);
        let (page, signing_in) = waiting_for_the_browser(&h, &tr).await;
        tr.cancel_sign_in();
        page.open();
        assert_eq!(soon("the cancelled sign-in", signing_in).await, given_up());
        h.settle().await;
        assert_nothing_was_connected(&h, &tr);
    });
}

#[test]
fn signing_out_while_the_browser_is_waited_for_ends_the_wait() {
    scenario(async |h| {
        let tr = h.start().await;
        let (page, signing_in) = waiting_for_the_browser(&h, &tr).await;
        let out = tr.sign_out();
        assert_eq!(soon("the cancelled sign-in", signing_in).await, given_up());
        soon("the sign-out", out).await.unwrap();
        page.open();
        h.settle().await;
        assert_nothing_was_connected(&h, &tr);
        // Nothing is left of either: a new sign-in works.
        assert_eq!(h.sign_in_as(&tr, SARA).await, Ok(()));
    });
}

#[test]
fn shutting_down_while_the_browser_is_waited_for_ends_the_wait() {
    scenario(async |h| {
        let tr = h.start().await;
        let (page, signing_in) = waiting_for_the_browser(&h, &tr).await;
        soon("the shutdown", tr.shutdown(Duration::from_secs(3))).await;
        assert_eq!(soon("the cancelled sign-in", signing_in).await, given_up());
        page.open();
        h.settle().await;
        assert_nothing_was_connected(&h, &tr);
        assert_eq!(h.time.active(), 0);
    });
}

#[test]
fn asking_twice_at_once_opens_one_page() {
    scenario(async |h| {
        let tr = h.start().await;
        let (page, first) = waiting_for_the_browser(&h, &tr).await;
        // Asked again while the page is open: the same run.
        let second = tr.sign_in();
        yield_all().await;
        assert_eq!((h.api.ping.count(), h.browser.request.count()), (1, 1));
        page.open();
        assert_eq!((soon("the first", first).await, soon("the second", second).await), (Ok(()), Ok(())));
        assert_eq!((h.browser.request.count(), h.api.device_code.count()), (1, 1));
        assert_eq!(h.tokens.saved.borrow().len(), 1);
    });
}

#[test]
fn a_browser_that_fails_is_a_generic_error_logged_without_any_code() {
    scenario(async |h| {
        h.allow_logs(&[Line::Starting("Sign-in failed")]);
        let tr = h.start().await;
        h.browser.request.once(|_| Err(SignInStop::Failed("no browser would open".into())));
        assert_eq!(tr.sign_in().await, failure(BridgeErrorCode::Generic, EN_GENERIC));
        assert_eq!(h.logs.borrow().len(), 1);
        assert!(h.logs.borrow()[0].contains("no browser would open"));
        assert_nothing_was_connected(&h, &tr);
    });
}

/* ---------- what the server refuses ---------- */

/// A code works once: unlike a Clerk token, a refused one is never asked for again by itself.
#[test]
fn a_refused_code_ends_the_attempt_with_a_message() {
    scenario(async |h| {
        let tr = h.start().await;
        refuse_once(&h.api.device_code, api_error(401, "unauthorized"));
        let unconfirmed = failure(BridgeErrorCode::Unauthorized, "The sign-in couldn't be confirmed. Try again.");
        assert_eq!(tr.sign_in().await, unconfirmed);
        assert_eq!((h.browser.request.count(), h.api.device_code.count()), (1, 1));
        assert!(h.tokens.saved.borrow().is_empty());
        // The person's own retry opens a new page.
        assert_eq!(tr.sign_in().await, Ok(()));
        assert_eq!(codes(&h), ["grant-code-1:sara@demo.quart", "grant-code-2:sara@demo.quart"]);
    });
}

#[test]
fn a_refused_code_does_not_run_the_path_of_a_revoked_key() {
    scenario(async |h| {
        // Sara's changes wait on this computer from an earlier session.
        let tr = h.boot().await;
        refuse(&h.api.upsert_entry, offline());
        tr.start_timer(P1, None).await.unwrap();
        tr.stop().await.unwrap();
        tr.sign_out().await.unwrap();
        h.settle().await;
        let pending = tr.view().pending;
        assert!(pending > 0);
        let clears = h.tokens.clears.get();
        let outbox_before = h.read_text("outbox.json").await;

        for (status, code_name) in [(401, "unauthorized"), (403, "company_suspended")] {
            refuse(&h.api.device_code, api_error(status, code_name));
            assert!(tr.sign_in().await.is_err());
            h.settle().await;
            // No "session ended by the server" notice, no key deleted, the queue untouched.
            assert!(!notice_kinds(&tr).contains(&NoticeKind::SignedOut));
            assert_eq!(h.tokens.clears.get(), clears);
            assert!(!tr.view().signed_in);
            assert_eq!(tr.view().pending, pending);
            assert_eq!(h.read_text("outbox.json").await, outbox_before);
        }

        // The next sign-in works as usual, and the queue goes out under the new key.
        give(&h.api.device_code, DeviceLoginResponse { token: "tok-sara@demo.quart".into(), me: sara() });
        h.server.takes_entries(&h.api);
        assert_eq!(tr.sign_in().await, Ok(()));
        h.settle().await;
        assert!(tr.view().signed_in);
        assert_eq!(tr.view().pending, 0);
    });
}

#[test]
fn a_suspended_company_says_whom_to_write_to() {
    scenario(async |h| {
        let tr = h.start_with(TrackerDeps { seller_contact: "ventes@quart.tn".into(), ..h.deps() }).await;
        refuse(&h.api.device_code, api_error(403, "company_suspended"));
        let suspended = "Your company's account is suspended. For any question, write to ventes@quart.tn.";
        assert_eq!(tr.sign_in().await, failure(BridgeErrorCode::Suspended, suspended));
        assert_eq!(h.tokens.value(), None);
        assert!(!tr.view().signed_in);
        assert_eq!(tr.view().seller_contact, "ventes@quart.tn");
        tr.set_locale(Locale::Fr);
        let suspendu = "Le compte de votre entreprise est suspendu. Pour toute question, écrivez à ventes@quart.tn.";
        assert_eq!(tr.sign_in().await, failure(BridgeErrorCode::Suspended, suspendu));
    });
}

#[test]
fn any_other_refusal_is_a_generic_error_logged_by_its_code_only() {
    scenario(async |h| {
        h.allow_logs(&[Line::Starting("Sign-in failed")]);
        let tr = h.start().await;
        let refusals = [(422, "validation"), (403, "forbidden"), (500, "internal"), (503, "unavailable")];
        for (n, (status, code_name)) in refusals.into_iter().enumerate() {
            refuse_once(&h.api.device_code, api_error(status, code_name));
            assert_eq!(tr.sign_in().await, failure(BridgeErrorCode::Generic, EN_GENERIC));
            let logs = h.logs.borrow();
            assert_eq!(logs.len(), n + 1);
            assert!(logs[n].contains(code_name), "{}", logs[n]);
        }
        assert!(h.tokens.saved.borrow().is_empty());
        assert!(!tr.view().signed_in);
    });
}

#[test]
fn a_server_lost_after_the_browser_answered_is_the_offline_message_and_a_retry_takes_a_new_code() {
    scenario(async |h| {
        let tr = h.start().await;
        refuse_once(&h.api.device_code, offline());
        assert_eq!(tr.sign_in().await, failure(BridgeErrorCode::Offline, EN_OFFLINE));
        assert!(!tr.view().online);
        assert_eq!(tr.sign_in().await, Ok(()));
        assert_eq!(codes(&h), ["grant-code-1:sara@demo.quart", "grant-code-2:sara@demo.quart"]);
    });
}

#[test]
fn an_answer_without_a_device_key_is_a_generic_error_and_nothing_is_stored() {
    scenario(async |h| {
        h.allow_logs(&[Line::Starting("Sign-in failed")]);
        let tr = h.start().await;
        give_once(&h.api.device_code, DeviceLoginResponse { token: String::new(), me: sara() });
        assert_eq!(code(tr.sign_in().await), BridgeErrorCode::Generic);
        assert_eq!(h.logs.borrow().len(), 1);
        assert!(h.tokens.saved.borrow().is_empty());
        assert!(!tr.view().signed_in);
    });
}

/* ---------- signing out, and the server's address ---------- */

#[test]
fn a_sign_out_forgets_the_device_key_and_leaves_the_browser_alone() {
    scenario(async |h| {
        let tr = h.boot().await;
        tr.sign_out().await.unwrap();
        assert!(h.tokens.clears.get() > 0);
        assert_eq!(h.tokens.value(), None);
        assert!(!tr.view().signed_in);
        assert_eq!(tr.view().user, None);
        // Signing out of the app never signs the browser out.
        assert_eq!(h.browser.request.count(), 1);
        assert!(h.opened.borrow().is_empty());
    });
}

#[test]
fn a_release_build_has_one_fixed_server_and_ignores_a_saved_one() {
    scenario(async |h| {
        let first = h.start().await;
        assert_eq!(first.set_server_url(Some("https://other.example.com")).await, Ok(()));
        h.settle().await;
        first.dispose();

        let server = Rc::new(ServerSetting::new(DEFAULT_SERVER));
        let tr = h.start_with(TrackerDeps { custom_server: false, server: server.clone(), ..h.deps() }).await;
        assert_eq!(server.url(), DEFAULT_SERVER);
        assert_eq!(tr.view().server_url, DEFAULT_SERVER);
        assert_eq!(tr.view().default_server_url, DEFAULT_SERVER);
        assert_eq!(code(tr.set_server_url(Some("https://other.example.com")).await), BridgeErrorCode::Generic);
        assert_eq!(server.url(), DEFAULT_SERVER);
    });
}
