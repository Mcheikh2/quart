//! The sign-in, from the button to a device key: the server answers, the person approves this
//! computer in their browser, and the browser's single-use code is traded for the key. The code and
//! its secret go from the browser's answer to the exchange and nowhere else.
//!
//! Everything here is a sign-in result. A 401 is never "the device key was revoked": no key is in
//! use yet.

use std::rc::Rc;

use quart_core::api::{DeviceInfo, DeviceLoginResponse};
use quart_core::bridge::{BridgeErrorCode, BridgeFailure, BridgeResult};
use quart_core::errors::ClientError;
use quart_core::ports::SignInStop;

use crate::Tracker;

/// Why a sign-in ended without a device key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refusal {
    /// The person gave up: nothing to say.
    Cancelled,
    Offline,
    /// The code was unknown, used, expired or asked for by another app.
    Unconfirmed,
    Suspended,
    Generic,
}

fn refusal_of(e: &ClientError) -> Refusal {
    match e {
        ClientError::Network(_) => Refusal::Offline,
        ClientError::Api { status: 401, .. } => Refusal::Unconfirmed,
        e if e.is(403, "company_suspended") => Refusal::Suspended,
        _ => Refusal::Generic,
    }
}

impl Tracker {
    /// The sign-ins asked for so far are given up: the one waiting for the browser connects nothing,
    /// whatever the browser answers, and one that hasn't opened it yet never does. Once the code is
    /// being traded for the key, the sign-in goes on.
    pub(crate) fn give_up_sign_in(&self) {
        self.account.attempt.set(self.account.attempt.get() + 1);
        if self.account.browser_open.get() {
            self.deps.sign_in.cancel();
        }
    }

    /// `attempt`: the count of [`crate::account::Account::attempt`] when this sign-in was asked for.
    pub(crate) async fn do_sign_in(self: Rc<Self>, attempt: u64) -> BridgeResult {
        if self.session().is_none() {
            return Err(self.failure("auth.generic", BridgeErrorCode::Generic));
        }
        if self.account.signed_in.get() {
            return Err(self.failure("desktop.error.alreadySignedIn", BridgeErrorCode::Generic));
        }
        match self.ask_for_key(attempt).await {
            Ok(login) => self.begin_session(login).await,
            Err(refusal) => Err(self.refused(refusal)),
        }
    }

    async fn ask_for_key(self: &Rc<Self>, attempt: u64) -> Result<DeviceLoginResponse, Refusal> {
        let given_up = || self.disposed.get() || attempt != self.account.attempt.get();
        if given_up() {
            return Err(Refusal::Cancelled);
        }
        // Without a server the browser would only show its own error page.
        if self.net.ping().await.is_err_and(|e| e.is_network()) {
            return Err(Refusal::Offline);
        }
        // Given up while the server was asked: the browser must not open any more.
        if given_up() {
            return Err(Refusal::Cancelled);
        }
        let device = DeviceInfo { device_name: self.deps.device_name.clone(), platform: self.deps.platform };
        self.set_browser_open(true);
        let answer = self.deps.sign_in.request(&device).await;
        self.set_browser_open(false);
        // Also when the browser's approval was already on its way: the person's "cancel" wins.
        if given_up() {
            return Err(Refusal::Cancelled);
        }
        let grant = answer.map_err(|stop| match stop {
            SignInStop::Cancelled => Refusal::Cancelled,
            SignInStop::Failed(e) => {
                self.log(&format!("Sign-in failed: {e}"));
                Refusal::Generic
            }
        })?;
        let login = self.net.device_code(&grant).await.map_err(|e| {
            let refusal = refusal_of(&e);
            if refusal == Refusal::Generic {
                self.log(&format!("Sign-in failed: {e}"));
            }
            refusal
        })?;
        if login.token.is_empty() {
            self.log("Sign-in failed: the exchange answered without a device key");
            return Err(Refusal::Generic);
        }
        Ok(login)
    }

    fn set_browser_open(self: &Rc<Self>, open: bool) {
        self.account.browser_open.set(open);
        self.emit_view();
    }

    /// What the window says when a sign-in ends without a device key.
    fn refused(&self, refusal: Refusal) -> BridgeFailure {
        match refusal {
            Refusal::Cancelled => BridgeFailure { error: String::new(), code: BridgeErrorCode::Cancelled },
            Refusal::Offline => self.failure("desktop.error.signInOffline", BridgeErrorCode::Offline),
            Refusal::Unconfirmed => self.failure("desktop.error.signInUnconfirmed", BridgeErrorCode::Unauthorized),
            Refusal::Suspended => BridgeFailure {
                error: self.text("company.suspended", &[("email", &self.seller_contact())]),
                code: BridgeErrorCode::Suspended,
            },
            Refusal::Generic => self.failure("auth.generic", BridgeErrorCode::Generic),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_refusal_of_the_exchange_has_its_answer() {
        assert_eq!(refusal_of(&ClientError::network("offline")), Refusal::Offline);
        assert_eq!(refusal_of(&ClientError::api(401, "unauthorized")), Refusal::Unconfirmed);
        assert_eq!(refusal_of(&ClientError::api(403, "company_suspended")), Refusal::Suspended);
        assert_eq!(refusal_of(&ClientError::api(403, "forbidden")), Refusal::Generic);
        assert_eq!(refusal_of(&ClientError::api(422, "validation")), Refusal::Generic);
        assert_eq!(refusal_of(&ClientError::api(500, "internal")), Refusal::Generic);
        assert_eq!(refusal_of(&ClientError::Validation("Invalid request".into())), Refusal::Generic);
    }
}
