//! A sign-in running against a pretend browser: the addresses the app opens, and raw requests to
//! the port it listens on.

#![allow(dead_code, reason = "each test file uses its part")]

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::Rc;

use quart_core::api::{DeviceInfo, Platform};
use quart_core::ports::{SignInGrant, SignInSource, SignInStop};
use quart_core::server_url::ServerSetting;
use quart_core::task::{LocalFuture, start};
use quart_core::testing::yield_all;
use quart_signin::BrowserSignIn;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use url::Url;

pub const SERVER: &str = "https://quart.test";
pub const CODE: &str = "KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK";

pub type Ended = Result<SignInGrant, SignInStop>;

pub struct App {
    pub sign_in: Rc<BrowserSignIn>,
    /// Every address opened in the browser, in order.
    pub opened: Rc<RefCell<Vec<String>>>,
    /// The browser can't be opened from now on.
    pub no_browser: Rc<Cell<bool>>,
}

impl App {
    pub fn new(server: &str) -> Self {
        let (opened, no_browser) = (Rc::new(RefCell::new(Vec::new())), Rc::new(Cell::new(false)));
        let (addresses, broken) = (opened.clone(), no_browser.clone());
        let open_url = Rc::new(move |url: &str| {
            addresses.borrow_mut().push(url.to_owned());
            // As a system error might: with the address in it.
            if broken.get() { Err(format!("no program opens {url}").into()) } else { Ok(()) }
        });
        Self { sign_in: Rc::new(BrowserSignIn::new(Rc::new(ServerSetting::new(server)), open_url)), opened, no_browser }
    }

    /// Asks for a sign-in and lets it open the browser.
    pub async fn ask(&self) -> (LocalFuture<Ended>, Page) {
        let sign_in = self.sign_in.clone();
        let device = DeviceInfo { device_name: "PC d'Anaïs & Co".into(), platform: Platform::Windows };
        let ended = start(async move { sign_in.request(&device).await });
        yield_all().await;
        (ended, Page::new(self.opened.borrow().last().expect("an address was opened")))
    }
}

/// The page the app opened, as the browser sees its address.
pub struct Page {
    pub address: Url,
    pub query: HashMap<String, String>,
    pub port: u16,
}

impl Page {
    pub fn new(address: &str) -> Self {
        let address = Url::parse(address).expect("an address");
        let query: HashMap<_, _> = address.query_pairs().into_owned().collect();
        let port = query["port"].parse().expect("a port");
        Self { address, query, port }
    }

    pub fn state(&self) -> &str {
        &self.query["state"]
    }

    /// What the page sends the browser to after Connect.
    pub fn connected(&self) -> String {
        format!("/callback?code={CODE}&state={}", self.state())
    }

    pub fn cancelled(&self) -> String {
        format!("/callback?error=cancelled&state={}", self.state())
    }

    pub async fn connect(&self) -> TcpStream {
        TcpStream::connect(("127.0.0.1", self.port)).await.expect("the app listens")
    }

    /// A browser's request for `target`, and the whole answer.
    pub async fn get(&self, target: &str) -> String {
        let port = self.port;
        self.send(format!("GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/html\r\n\r\n").as_bytes()).await
    }

    pub async fn send(&self, request: &[u8]) -> String {
        let mut stream = self.connect().await;
        // The app may answer, and stop reading, before it has everything.
        let _ = stream.write_all(request).await;
        answer(&mut stream).await
    }
}

pub async fn answer(stream: &mut TcpStream) -> String {
    let mut text = Vec::new();
    stream.read_to_end(&mut text).await.expect("an answer");
    String::from_utf8(text).expect("text")
}

pub fn status(answer: &str) -> &str {
    answer.split(' ').nth(1).unwrap_or_default()
}

pub fn header<'a>(answer: &'a str, name: &str) -> Option<&'a str> {
    answer.lines().find_map(|line| line.split_once(": ").filter(|(n, _)| n.eq_ignore_ascii_case(name)).map(|(_, value)| value))
}
