//! The one HTTP client the app's requests go through: Windows' proxy settings, no cookies.

use hyper_util::client::proxy::matcher::Matcher;
use reqwest::redirect::Policy;
use reqwest::{Client, Proxy, Url};

thread_local! {
    /// Built once, on the engine's thread, where every request is made.
    static CLIENT: Result<Client, reqwest::Error> = client_through(system_proxy);
}

/// The shared client (a cheap handle on it), or `None` when Windows' TLS can't be set up.
pub(crate) fn client() -> Option<Client> {
    CLIENT.with(|c| c.as_ref().ok().cloned())
}

/// `proxy` is asked again for each new connection.
fn client_through(proxy: impl Fn(&Url) -> Option<String> + Send + Sync + 'static) -> Result<Client, reqwest::Error> {
    // Quart never redirects, and a redirect that was followed could carry the device key elsewhere.
    Client::builder().redirect(Policy::none()).proxy(Proxy::custom(proxy)).build()
}

/// The proxy Windows is set to use for `url` at this moment. reqwest itself reads that setting only
/// once: a laptop that left the office would stay offline until Quart is started again.
fn system_proxy(url: &Url) -> Option<String> {
    let proxy = Matcher::from_system().intercept(&url.as_str().parse().ok()?)?;
    Some(proxy.uri().to_string())
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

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
        let client = client_through(move |_| read.lock().unwrap().clone()).unwrap();

        let (sent, seen) = tokio::join!(client.get(&url).send(), answer_one(office));
        assert_eq!((sent.unwrap().status().as_u16(), seen), (204, format!("GET {url} HTTP/1.1")));

        // At home: no proxy any more, and the office's is out of reach.
        *setting.lock().unwrap() = None;
        let (sent, seen) = tokio::join!(client.get(&url).send(), answer_one(quart));
        assert_eq!((sent.unwrap().status().as_u16(), seen.as_str()), (204, "GET /here HTTP/1.1"));
    }
}
