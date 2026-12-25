//! Signing in through the person's own browser.
//!
//! The app opens Quart's `/connect` page and listens on this computer only (127.0.0.1) for the
//! single-use code that page hands back. The code is worth nothing without the verifier, which
//! never leaves the app until the exchange (PKCE, RFC 7636; loopback redirect, RFC 8252).

use std::rc::Rc;

use async_trait::async_trait;
use quart_core::api::DeviceInfo;
use quart_core::ports::{OpenUrl, SignInGrant, SignInSource, SignInStop};
use quart_core::server_url::ServerSetting;

pub struct BrowserSignIn {
    server: Rc<ServerSetting>,
    open_url: OpenUrl,
}

impl BrowserSignIn {
    pub fn new(server: Rc<ServerSetting>, open_url: OpenUrl) -> Self {
        Self { server, open_url }
    }
}

#[async_trait(?Send)]
impl SignInSource for BrowserSignIn {
    async fn request(&self, device: &DeviceInfo) -> Result<SignInGrant, SignInStop> {
        let _ = (device, &self.server, &self.open_url);
        todo!()
    }
    fn reopen(&self) {
        todo!()
    }
    fn cancel(&self) {
        todo!()
    }
}
