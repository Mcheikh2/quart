//! What the page may say to the app: `GET /callback?code=…&state=…`, or `error=cancelled`.

use url::form_urlencoded;

use crate::secret;

pub enum Answer {
    /// The person clicked Connect: the single-use code.
    Code(String),
    Cancelled,
}

/// What a true answer comes with.
#[derive(Clone, Copy)]
pub struct Expected<'a> {
    pub port: u16,
    pub state: &'a str,
}

/// A refusal, as an HTTP status line has it.
pub type Refusal = &'static str;

const BAD_REQUEST: Refusal = "400 Bad Request";
const NOT_FOUND: Refusal = "404 Not Found";
const METHOD_NOT_ALLOWED: Refusal = "405 Method Not Allowed";

/// Reads the head of an HTTP request (its request line and headers). Any program of this computer
/// and any page of the browser can send one, so nothing is guessed.
pub fn read(head: &[u8], expected: Expected) -> Result<Answer, Refusal> {
    let head = str::from_utf8(head).map_err(|_| BAD_REQUEST)?;
    let (request, headers) = head.split_once("\r\n").ok_or(BAD_REQUEST)?;
    let mut parts = request.split(' ');
    let (Some(method), Some(target), Some("HTTP/1.1" | "HTTP/1.0"), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(BAD_REQUEST);
    };
    // A site can make its own name lead here (DNS rebinding); the browser still sends that name.
    let mut hosts =
        headers.split("\r\n").filter_map(|line| line.split_once(':')).filter(|(name, _)| name.eq_ignore_ascii_case("host"));
    let (Some((_, host)), None) = (hosts.next(), hosts.next()) else { return Err(BAD_REQUEST) };
    if host.trim() != format!("127.0.0.1:{}", expected.port) {
        return Err(BAD_REQUEST);
    }
    if method != "GET" {
        return Err(METHOD_NOT_ALLOWED);
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    if path != "/callback" {
        return Err(NOT_FOUND);
    }
    if !only(query, "state")?.is_some_and(|state| secret::same(&state, expected.state)) {
        return Err(BAD_REQUEST);
    }
    match (only(query, "code")?, only(query, "error")?) {
        (Some(code), None) if secret::is_well_formed(&code) => Ok(Answer::Code(code)),
        (None, Some(error)) if error == "cancelled" => Ok(Answer::Cancelled),
        _ => Err(BAD_REQUEST),
    }
}

/// The value of a field; given twice, it is no answer of the page's.
fn only(query: &str, name: &str) -> Result<Option<String>, Refusal> {
    let mut values = form_urlencoded::parse(query.as_bytes()).filter(|(n, _)| n == name).map(|(_, value)| value.into_owned());
    let first = values.next();
    if values.next().is_some() { Err(BAD_REQUEST) } else { Ok(first) }
}
