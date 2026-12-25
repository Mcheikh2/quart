//! Signing in through the person's own browser.
//!
//! The app opens Quart's `/connect` page and listens on this computer only (127.0.0.1) for the
//! single-use code that page hands back. The code is worth nothing without the verifier, which
//! never leaves the app until the exchange (PKCE, RFC 7636; loopback redirect, RFC 8252).

mod callback;
mod listener;
mod secret;

use std::cell::RefCell;
use std::net::{Ipv4Addr, TcpListener as StdListener};
use std::rc::Rc;
use std::time::Duration;

use async_trait::async_trait;
use quart_core::api::{DeviceInfo, Platform};
use quart_core::ports::{OpenUrl, PortError, SignInGrant, SignInSource, SignInStop};
use quart_core::server_url::{ServerSetting, secure_url};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use url::Url;

use crate::callback::{Answer, Expected};

/// How long the page may stay open before the app stops waiting for it.
const WAIT_LIMIT: Duration = Duration::from_secs(10 * 60);

pub struct BrowserSignIn {
    server: Rc<ServerSetting>,
    open_url: OpenUrl,
    running: RefCell<Option<Rc<Attempt>>>,
}

/// One sign-in, from the page's opening to its answer.
struct Attempt {
    /// The page's whole address. It holds `state`: it never goes to a log.
    page: String,
    state: String,
    cancelled: Notify,
}

impl BrowserSignIn {
    pub fn new(server: Rc<ServerSetting>, open_url: OpenUrl) -> Self {
        Self { server, open_url, running: RefCell::new(None) }
    }

    fn open(&self, attempt: &Attempt) -> Result<(), PortError> {
        (self.open_url)(&attempt.page).map_err(|e| {
            let reason = e.to_string();
            // Whatever opens the browser may quote what it was given.
            if reason.contains(&attempt.state) || reason.contains("/connect") {
                "the browser could not be opened".into()
            } else {
                format!("the browser could not be opened: {reason}").into()
            }
        })
    }
}

/// Forgets the attempt when its request is over, however it ends, unless another took its place.
struct Running<'a>(&'a BrowserSignIn, Rc<Attempt>);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.running.borrow_mut().take_if(|current| Rc::ptr_eq(current, &self.1));
    }
}

#[async_trait(?Send)]
impl SignInSource for BrowserSignIn {
    async fn request(&self, device: &DeviceInfo) -> Result<SignInGrant, SignInStop> {
        let verifier = secret::random().map_err(SignInStop::Failed)?;
        let state = secret::random().map_err(SignInStop::Failed)?;
        let server = self.server.url().trim_end_matches('/').to_owned();
        let (listener, port) = listen().map_err(failed)?;
        let page = page_address(&server, port, &state, &secret::challenge(&verifier), device)
            .ok_or_else(|| failed("the server's address can't be opened in a browser"))?;

        let attempt = Rc::new(Attempt { page: page.into(), state, cancelled: Notify::new() });
        // The page opened last is the one the person sees.
        if let Some(earlier) = self.running.replace(Some(attempt.clone())) {
            earlier.cancelled.notify_one();
        }
        let _running = Running(self, attempt.clone());
        self.open(&attempt).map_err(SignInStop::Failed)?;

        let expected = Expected { port, state: &attempt.state };
        let answer = tokio::select! {
            answer = listener::answer(&listener, expected, &server) => answer,
            () = attempt.cancelled.notified() => Answer::Cancelled,
            () = tokio::time::sleep(WAIT_LIMIT) => Answer::Cancelled,
        };
        match answer {
            Answer::Code(code) => Ok(SignInGrant { code, verifier }),
            Answer::Cancelled => Err(SignInStop::Cancelled),
        }
    }

    fn reopen(&self) {
        let attempt = self.running.borrow().clone();
        if let Some(Err(e)) = attempt.map(|attempt| self.open(&attempt)) {
            // The page opened first may still answer.
            log::warn!("sign-in: {e}");
        }
    }

    fn cancel(&self) {
        if let Some(attempt) = self.running.take() {
            attempt.cancelled.notify_one();
        }
    }
}

fn failed(e: impl Into<PortError>) -> SignInStop {
    SignInStop::Failed(e.into())
}

/// Listens on a free port of this computer, which no other computer can reach.
fn listen() -> std::io::Result<(TcpListener, u16)> {
    let listener = StdListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    Ok((TcpListener::from_std(listener)?, port))
}

/// Quart's page for connecting this computer; `None` for a server it may not be opened on.
fn page_address(server: &str, port: u16, state: &str, challenge: &str, device: &DeviceInfo) -> Option<Url> {
    let mut page = secure_url(&format!("{server}/connect"))?;
    page.query_pairs_mut()
        .append_pair("port", &port.to_string())
        .append_pair("state", state)
        .append_pair("challenge", challenge)
        .append_pair("device", &device.device_name)
        .append_pair(
            "platform",
            match device.platform {
                Platform::Windows => "windows",
                Platform::Macos => "macos",
            },
        );
    Some(page)
}
