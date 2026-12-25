//! Which pages the window may show (`apps/desktop/src/main/windows/navigation-policy.ts`).

use tauri::Url;

/// Where the app's own page is served from on Windows. Nothing leaves the computer: Tauri answers
/// for this address itself.
const APP_HOST: &str = "tauri.localhost";

/// Whether the address belongs to the app itself: its built-in page, or the development server's
/// (`dev_url`) in development only.
pub fn is_app_url(url: &Url, dev_url: Option<&Url>) -> bool {
    let web = matches!(url.scheme(), "http" | "https");
    if dev_url.is_some_and(|dev| web && url.origin() == dev.origin()) {
        return true;
    }
    url.scheme() == "http" && url.host_str() == Some(APP_HOST) && url.port().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(url: &str, dev: Option<&str>) -> bool {
        is_app_url(&url.parse().unwrap(), dev.map(|d| d.parse().unwrap()).as_ref())
    }
    const DEV: Option<&str> = Some("http://127.0.0.1:3250");

    #[test]
    fn allows_the_dev_server_origin() {
        assert!(allowed("http://127.0.0.1:3250/#/x", DEV));
    }

    #[test]
    fn allows_the_built_in_page() {
        assert!(allowed("http://tauri.localhost/", None));
        assert!(allowed("http://tauri.localhost/index.html", None));
    }

    #[test]
    fn denies_files_other_origins_and_other_schemes() {
        for url in [
            "file:///C:/Windows/win.ini",
            "https://example.com",
            "http://127.0.0.1:3251/",
            "http://localhost:3250/",
            "http://tauri.localhost.example.com/",
            "http://tauri.localhost:8080/",
            "https://tauri.localhost/",
            "javascript:alert(1)",
            "data:text/html,x",
            "about:blank",
        ] {
            assert!(!allowed(url, DEV), "{url}");
        }
    }

    #[test]
    fn denies_the_dev_origin_in_a_built_app() {
        assert!(!allowed("http://127.0.0.1:3250/", None));
    }
}
