//! A small HTTP server on this computer, for the tests that need real answers.
#![allow(dead_code, reason = "each test file uses a part of it")]

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

#[derive(Debug, Clone)]
pub struct Request {
    pub method: String,
    /// The path and the query.
    pub path: String,
    /// By lower-case name.
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }

    pub fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).expect("a JSON body")
    }
}

pub enum Reply {
    /// These bytes, then the connection closes.
    Bytes(Vec<u8>),
    /// These bytes, then nothing: the connection stays open until the other side leaves.
    Stall(Vec<u8>),
    /// These bytes, then a body that never ends.
    Endless(Vec<u8>),
}

pub fn head(status: u16, headers: &[(&str, &str)]) -> Vec<u8> {
    let headers: String = headers.iter().map(|(name, value)| format!("{name}: {value}\r\n")).collect();
    format!("HTTP/1.1 {status} Test\r\nconnection: close\r\n{headers}\r\n").into_bytes()
}

pub fn answer(status: u16, content_type: &str, body: impl AsRef<[u8]>) -> Reply {
    let body = body.as_ref();
    let mut bytes = head(status, &[("content-type", content_type), ("content-length", &body.len().to_string())]);
    bytes.extend_from_slice(body);
    Reply::Bytes(bytes)
}

pub fn json(status: u16, body: serde_json::Value) -> Reply {
    answer(status, "application/json", body.to_string())
}

pub struct TestServer {
    pub url: String,
    seen: Rc<RefCell<Vec<Request>>>,
    left: Rc<Cell<usize>>,
}

impl TestServer {
    pub async fn start(reply: impl Fn(&Request) -> Reply + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a free port");
        let url = format!("http://{}", listener.local_addr().expect("an address"));
        let (seen, left) = (Rc::<RefCell<Vec<Request>>>::default(), Rc::<Cell<usize>>::default());
        let (seen_too, left_too, reply) = (seen.clone(), left.clone(), Rc::new(reply));
        tokio::task::spawn_local(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (seen, left, reply) = (seen_too.clone(), left_too.clone(), reply.clone());
                tokio::task::spawn_local(async move {
                    serve(stream, &seen, &*reply).await;
                    left.set(left.get() + 1);
                });
            }
        });
        Self { url, seen, left }
    }

    pub fn requests(&self) -> Vec<Request> {
        self.seen.borrow().clone()
    }

    /// Waits until `count` connections are over, whoever closed them.
    pub async fn connections_over(&self, count: usize) {
        let over = async {
            while self.left.get() < count {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(10), over).await.expect("the client leaves");
    }
}

async fn serve(mut stream: TcpStream, seen: &RefCell<Vec<Request>>, reply: &dyn Fn(&Request) -> Reply) {
    let Some(request) = read_request(&mut stream).await else {
        return;
    };
    let reply = reply(&request);
    seen.borrow_mut().push(request);
    match reply {
        Reply::Bytes(bytes) => {
            let _ = stream.write_all(&bytes).await;
            let _ = stream.shutdown().await;
        }
        Reply::Stall(bytes) => {
            let _ = stream.write_all(&bytes).await;
            while matches!(stream.read(&mut [0; 64]).await, Ok(n) if n > 0) {}
        }
        Reply::Endless(bytes) => {
            let _ = stream.write_all(&bytes).await;
            while stream.write_all(&[7; 16_384]).await.is_ok() {}
        }
    }
}

async fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let mut bytes = Vec::new();
    let body_at = loop {
        if let Some(at) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
            break at + 4;
        }
        if stream.read_buf(&mut bytes).await.ok()? == 0 {
            return None;
        }
    };
    let text = String::from_utf8(bytes[..body_at].to_vec()).ok()?;
    let mut lines = text.lines();
    let mut first = lines.next()?.split(' ');
    let (method, path) = (first.next()?.to_owned(), first.next()?.to_owned());
    let headers: BTreeMap<String, String> =
        lines.filter_map(|l| l.split_once(": ")).map(|(n, v)| (n.to_ascii_lowercase(), v.to_owned())).collect();
    let length = headers.get("content-length").map_or(0, |n| n.parse().expect("a length"));
    let mut body = bytes.split_off(body_at);
    while body.len() < length {
        if stream.read_buf(&mut body).await.ok()? == 0 {
            return None;
        }
    }
    Some(Request { method, path, headers, body })
}
