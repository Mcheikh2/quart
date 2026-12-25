//! The few lines of HTTP the browser needs to bring the answer back.

use std::io;
use std::time::Duration;

use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{sleep, timeout};

use crate::callback::{self, Answer, Expected, Refusal};

/// A request's head; the page's is a kilobyte or so.
const MAX_HEAD: usize = 8 * 1024;
const READ_LIMIT: Duration = Duration::from_secs(5);
/// A browser may keep connections open that say nothing, and so may another program. They are read
/// side by side, so none keeps the answer waiting, but not without end.
const MAX_CONNECTIONS: usize = 64;

/// Waits for the page's answer, refusing everything else. The browser is sent on to the page that
/// says how it ended before this returns.
pub async fn answer(listener: &TcpListener, expected: Expected<'_>, server: &str) -> Answer {
    let mut connections = FuturesUnordered::new();
    loop {
        tokio::select! {
            Some(ended) = connections.next() => {
                if let Some(answer) = ended {
                    return answer;
                }
            }
            accepted = listener.accept(), if connections.len() < MAX_CONNECTIONS => match accepted {
                Ok((stream, _)) => connections.push(serve(stream, expected, server)),
                Err(e) => {
                    // That connection is lost, not the port. The pause keeps a lasting failure from spinning.
                    log::warn!("sign-in: a connection was lost: {e}");
                    sleep(Duration::from_millis(200)).await;
                }
            },
        }
    }
}

/// Reads one request and answers it; `Some` when it was the page's.
async fn serve(mut stream: TcpStream, expected: Expected<'_>, server: &str) -> Option<Answer> {
    let read = match timeout(READ_LIMIT, read_head(&mut stream)).await {
        Ok(Ok(head)) => head.and_then(|head| callback::read(&head, expected)),
        // It hung up.
        Ok(Err(_)) => return None,
        Err(_) => Err("408 Request Timeout"),
    };
    let response = match &read {
        Ok(Answer::Code(_)) => sent_on(server, "/connect/done"),
        Ok(Answer::Cancelled) => sent_on(server, "/connect/done?cancelled"),
        Err(refusal) => refused(refusal),
    };
    // The browser may be gone already: its answer counts all the same.
    let _ = timeout(READ_LIMIT, reply(&mut stream, &response, read.is_err())).await;
    read.ok()
}

/// The request line and the headers, up to the empty line that ends them.
async fn read_head(stream: &mut TcpStream) -> io::Result<Result<Vec<u8>, Refusal>> {
    let mut head = Vec::with_capacity(1024);
    let mut piece = [0; 1024];
    loop {
        let read = stream.read(&mut piece).await?;
        if read == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        // The empty line may be split between two pieces.
        let from = head.len().saturating_sub(3);
        head.extend_from_slice(&piece[..read]);
        let end = head[from..].windows(4).position(|w| w == b"\r\n\r\n").map(|at| from + at + 4);
        if end.unwrap_or(head.len()) > MAX_HEAD {
            return Ok(Err("431 Request Header Fields Too Large"));
        }
        if let Some(end) = end {
            head.truncate(end);
            return Ok(Ok(head));
        }
    }
}

fn sent_on(server: &str, page: &str) -> String {
    format!(
        "HTTP/1.1 302 Found\r\nLocation: {server}{page}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
         Content-Length: 0\r\nConnection: close\r\n\r\n"
    )
}

fn refused(refusal: Refusal) -> String {
    let length = refusal.len();
    format!(
        "HTTP/1.1 {refusal}\r\nContent-Type: text/plain\r\nCache-Control: no-store\r\nContent-Length: {length}\r\n\
         Connection: close\r\n\r\n{refusal}"
    )
}

async fn reply(stream: &mut TcpStream, response: &str, more_may_come: bool) -> io::Result<()> {
    stream.write_all(response.as_bytes()).await?;
    stream.shutdown().await?;
    if more_may_come {
        // Closing with something left unread would cut the connection before the refusal is read.
        let mut rest = [0; 4096];
        while stream.read(&mut rest).await? > 0 {}
    }
    Ok(())
}
