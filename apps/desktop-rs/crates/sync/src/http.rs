//! The one HTTP client the app's requests go through: Windows' proxy settings, no cookies.

use hyper_util::client::proxy::matcher::Matcher;
use quart_core::server_url::is_this_computer;
use reqwest::redirect::Policy;
use reqwest::{Client, Proxy, Response, Url};

thread_local! {
    /// Built once, on the engine's thread, where every request is made.
    static CLIENT: Result<Client, reqwest::Error> = client_through(system_proxy());
}

/// The shared client (a cheap handle on it), or `None` when Windows' TLS can't be set up.
pub(crate) fn client() -> Option<Client> {
    CLIENT.with(|c| c.as_ref().ok().cloned())
}

fn client_through(proxy: Proxy) -> Result<Client, reqwest::Error> {
    // Quart never redirects, and a redirect that was followed could carry the device key elsewhere.
    Client::builder().redirect(Policy::none()).proxy(proxy).build()
}

/// The proxy Windows is set to use, asked again for each new connection. reqwest itself reads that
/// setting only once: a laptop that left the office would stay offline until Quart is started again.
pub fn system_proxy() -> Proxy {
    Proxy::custom(|url| proxy_for(url, &Matcher::from_env(), &Matcher::from_system()))
}

/// `by_hand` is the environment's setting, `windows` that one or else Windows' own.
fn proxy_for(url: &Url, by_hand: &Matcher, windows: &Matcher) -> Option<String> {
    // Plain http is allowed to this computer because it never leaves it. Windows doesn't use its own
    // proxy for these addresses either.
    if is_this_computer(url) {
        return None;
    }
    let url = url.as_str().parse().ok()?;
    let (proxy, named_by_windows) = match by_hand.intercept(&url) {
        Some(proxy) => (proxy, false),
        None => (windows.intercept(&url)?, true),
    };
    let proxy = proxy.uri();
    match proxy.scheme_str()? {
        // "https=proxy:8080": Windows names the protocol a proxy is for, and the library takes it for
        // the one the proxy speaks. It would start with TLS, and never get an answer.
        "https" if named_by_windows => Some(format!("http://{}/", proxy.authority()?)),
        "http" | "https" => Some(proxy.to_string()),
        // SOCKS isn't spoken here: straight to the server, as without a proxy.
        _ => None,
    }
}

/// The body of an answer, or `None` when it is longer than `max` bytes: the rest is then not read.
pub(crate) async fn read_up_to(max: usize, mut answer: Response) -> Result<Option<Vec<u8>>, reqwest::Error> {
    if answer.content_length().is_some_and(|n| n > max as u64) {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = answer.chunk().await? {
        if bytes.len() + chunk.len() > max {
            return Ok(None);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Some(bytes))
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    fn none() -> Matcher {
        Matcher::builder().build()
    }

    #[test]
    fn a_proxy_windows_names_for_one_protocol_is_spoken_to_in_plain_http() {
        let url = Url::parse("https://quart.example/api").unwrap();
        // What the library makes of "https=proxy.corp:8080" and of "proxy.corp:8080".
        for windows in ["https://proxy.corp:8080/", "proxy.corp:8080"] {
            let windows = Matcher::builder().https(windows).build();
            assert_eq!(proxy_for(&url, &none(), &windows).as_deref(), Some("http://proxy.corp:8080/"));
        }
        // An address a person wrote in HTTPS_PROXY means what it says.
        let by_hand = Matcher::builder().https("https://proxy.corp:8443").build();
        assert_eq!(proxy_for(&url, &by_hand, &by_hand).as_deref(), Some("https://proxy.corp:8443/"));
    }

    #[test]
    fn no_proxy_without_a_setting_for_socks_or_for_this_computer() {
        let url = Url::parse("https://quart.example/api").unwrap();
        assert_eq!(proxy_for(&url, &none(), &none()), None);
        let socks = Matcher::builder().all("socks5://proxy.corp:1080").build();
        assert_eq!(proxy_for(&url, &socks, &socks), None);
        assert_eq!(proxy_for(&url, &none(), &socks), None);
        let everything = Matcher::builder().all("proxy.corp:8080").build();
        for local in ["http://localhost:3000/", "http://127.0.0.1:3000/", "http://[::1]:3000/"] {
            assert_eq!(proxy_for(&Url::parse(local).unwrap(), &everything, &everything), None, "{local}");
        }
    }

    #[tokio::test]
    async fn a_proxy_is_asked_to_pass_on_what_goes_over_https() {
        let proxy = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let windows = format!("https://{}/", proxy.local_addr().unwrap());
        let ask = move |url: &Url| proxy_for(url, &none(), &Matcher::builder().https(windows.as_str()).build());
        let client = client_through(Proxy::custom(ask)).unwrap();
        let (_, asked) = tokio::join!(client.get("https://quart.example/api").send(), answer_one(proxy));
        assert_eq!(asked, "CONNECT quart.example:443 HTTP/1.1");
    }

    /// Answers one request and gives its first line.
    async fn answer_one(listener: TcpListener) -> String {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut bytes = [0; 2048];
        let n = stream.read(&mut bytes).await.unwrap();
        stream.write_all(b"HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n").await.unwrap();
        String::from_utf8_lossy(&bytes[..n]).lines().next().unwrap_or_default().to_owned()
    }

    #[tokio::test]
    async fn a_proxy_setting_that_changes_is_followed_without_a_restart() {
        let (office, quart) = (TcpListener::bind("127.0.0.1:0").await.unwrap(), TcpListener::bind("127.0.0.1:0").await.unwrap());
        let url = format!("http://{}/here", quart.local_addr().unwrap());
        let setting = Arc::new(Mutex::new(Some(format!("http://{}", office.local_addr().unwrap()))));
        let read = setting.clone();
        let client = client_through(Proxy::custom(move |_| read.lock().unwrap().clone())).unwrap();

        let (sent, seen) = tokio::join!(client.get(&url).send(), answer_one(office));
        assert_eq!((sent.unwrap().status().as_u16(), seen), (204, format!("GET {url} HTTP/1.1")));

        // At home: no proxy any more, and the office's is out of reach.
        *setting.lock().unwrap() = None;
        let (sent, seen) = tokio::join!(client.get(&url).send(), answer_one(quart));
        assert_eq!((sent.unwrap().status().as_u16(), seen.as_str()), (204, "GET /here HTTP/1.1"));
    }
}
