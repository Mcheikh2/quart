//! The addresses the app may talk to (`apps/desktop/src/shared/server-url.ts`).

use std::cell::RefCell;

use url::Url;

const MAX_LENGTH: usize = 2048;
/// Plain http is only allowed to this computer (a local test server).
const LOCAL_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];

/// Requests to this address never leave the computer.
pub fn is_this_computer(url: &Url) -> bool {
    url.host_str().is_some_and(|host| LOCAL_HOSTS.contains(&host))
}

/// The parsed address when it is https, or http to this computer, with no credentials; `None` for
/// anything else. Used for every address the app sends to or downloads from.
pub fn secure_url(input: &str) -> Option<Url> {
    let url = Url::parse(input.trim()).ok()?;
    url.host_str().filter(|h| !h.is_empty())?;
    let scheme_ok = match url.scheme() {
        "https" => true,
        "http" => is_this_computer(&url),
        _ => false,
    };
    (scheme_ok && url.username().is_empty() && url.password().is_none()).then_some(url)
}

/// The Quart server address a person may type: as [`secure_url`], with no query or fragment.
/// Normalised: lower-case host, no trailing slash.
pub fn parse_server_url(input: &str) -> Option<String> {
    let input = input.trim();
    // Parsing drops an empty "?" or "#"; the text must not have them either.
    if input.is_empty() || input.encode_utf16().count() > MAX_LENGTH || input.contains(['?', '#']) {
        return None;
    }
    let url = secure_url(input)?;
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    Some(format!("{}://{}{port}{}", url.scheme(), url.host_str()?, url.path().trim_end_matches('/')))
}

/// The Quart server the app talks to: the build's default, unless the person set another one in
/// "Avancé" while signed out (development builds only). The API client reads `url()` on every
/// request; the tracker validates, saves and loads the custom address.
pub struct ServerSetting {
    default_url: String,
    custom: RefCell<Option<String>>,
}

impl ServerSetting {
    pub fn new(default_url: impl Into<String>) -> Self {
        Self { default_url: default_url.into(), custom: RefCell::new(None) }
    }

    pub fn url(&self) -> String {
        self.custom.borrow().clone().unwrap_or_else(|| self.default_url.clone())
    }

    pub fn default_url(&self) -> &str {
        &self.default_url
    }

    pub fn is_default(&self) -> bool {
        self.custom.borrow().is_none()
    }

    /// An already validated address, or `None` for the default.
    pub fn set(&self, url: Option<String>) {
        self.custom.replace(url.filter(|u| *u != self.default_url));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_anywhere_http_only_here() {
        assert_eq!(parse_server_url(" https://Quart.Example.com/ ").as_deref(), Some("https://quart.example.com"));
        assert_eq!(parse_server_url("https://example.com/quart//").as_deref(), Some("https://example.com/quart"));
        assert_eq!(parse_server_url("https://example.com:8443").as_deref(), Some("https://example.com:8443"));
        assert_eq!(parse_server_url("https://example.com:443").as_deref(), Some("https://example.com"));
        for local in ["http://localhost:3000", "http://127.0.0.1:3200", "http://[::1]:3200"] {
            assert_eq!(parse_server_url(local).as_deref(), Some(local));
        }
        for bad in [
            "",
            "   ",
            "quart.example.com",
            "http://quart.example.com",
            "http://localhost.evil.test",
            "ftp://example.com",
            "file:///c:/x",
            "https://user:pw@example.com",
            "https://user@example.com",
            "https://example.com?x=1",
            "https://example.com/?",
            "https://example.com#",
            "https://example.com/#x",
            "javascript:alert(1)",
        ] {
            assert_eq!(parse_server_url(bad), None, "{bad}");
        }
        assert_eq!(parse_server_url(&format!("https://example.com/{}", "x".repeat(MAX_LENGTH))), None);
    }

    #[test]
    fn the_default_is_never_a_custom_address() {
        let server = ServerSetting::new("https://quart.app");
        assert!(server.is_default());
        server.set(Some("https://other.test".into()));
        assert_eq!((server.url().as_str(), server.is_default()), ("https://other.test", false));
        server.set(Some("https://quart.app".into()));
        assert!(server.is_default());
        server.set(None);
        assert_eq!(server.url(), "https://quart.app");
    }
}
