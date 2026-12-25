//! The addresses a build carries, and which of them the environment may override
//! (`apps/desktop/src/main/config/app-config.ts`). The build script and the launch share this rule:
//! - the server address, the update feed and its public key are fixed when the app is built, from
//!   `QUART_API_URL`, `QUART_UPDATE_URL` and `QUART_UPDATE_PUBKEY`. A wrong one fails the build;
//! - a release build never reads them from the environment at run time;
//! - in development the environment overrides the addresses, for a local server.

use crate::server_url::{parse_server_url, secure_url};

const LOCAL_SERVER: &str = "http://localhost:3000";
pub const DEFAULT_SELLER_CONTACT: &str = "contact@quart.app";

/// What a build carries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildConfig {
    pub api_url: String,
    /// The update feed and the key that signs it. `None`: updates are off.
    pub update: Option<UpdateFeed>,
    pub seller_contact: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateFeed {
    pub url: String,
    pub public_key: String,
}

fn setting(env: &impl Fn(&str) -> Option<String>, name: &str) -> Option<String> {
    env(name).map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

/// Reads the build's settings. The error says which address the app may not use.
pub fn build_config(env: impl Fn(&str) -> Option<String>) -> Result<BuildConfig, String> {
    let api = setting(&env, "QUART_API_URL").unwrap_or_else(|| LOCAL_SERVER.to_owned());
    let api_url = parse_server_url(&api)
        .ok_or_else(|| format!("QUART_API_URL must be an https address (http only on this computer): {api}"))?;
    let update = match (setting(&env, "QUART_UPDATE_URL"), setting(&env, "QUART_UPDATE_PUBKEY")) {
        (None, _) => None,
        (Some(url), _) if secure_url(&url).is_none() => {
            return Err(format!("QUART_UPDATE_URL must be an https address (http only on this computer): {url}"));
        }
        // Without the key nothing could tell Quart's own installer from another one.
        (Some(_), None) => return Err("QUART_UPDATE_URL needs QUART_UPDATE_PUBKEY, the key its updates are signed with".into()),
        (Some(url), Some(public_key)) => Some(UpdateFeed { url, public_key }),
    };
    let seller_contact = setting(&env, "QUART_SELLER_CONTACT").unwrap_or_else(|| DEFAULT_SELLER_CONTACT.to_owned());
    Ok(BuildConfig { api_url, update, seller_contact })
}

/// The server address in use: the build's, which `QUART_API_URL` overrides in development only.
pub fn runtime_api_url(built: &str, development: bool, env: impl Fn(&str) -> Option<String>) -> String {
    let asked = if development { setting(&env, "QUART_API_URL") } else { None };
    asked.and_then(|url| parse_server_url(&url)).unwrap_or_else(|| built.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(vars: &'static [(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        |name| vars.iter().find(|(n, _)| *n == name).map(|(_, v)| (*v).to_owned())
    }

    #[test]
    fn an_unset_build_talks_to_a_local_server_with_updates_off() {
        let config = build_config(env(&[("QUART_UPDATE_URL", "  ")])).unwrap();
        assert_eq!(config.api_url, "http://localhost:3000");
        assert_eq!(config.update, None);
        assert_eq!(config.seller_contact, "contact@quart.app");
    }

    #[test]
    fn a_wrong_address_fails_the_build() {
        assert!(build_config(env(&[("QUART_API_URL", "http://quart.app")])).unwrap_err().contains("QUART_API_URL"));
        assert!(build_config(env(&[("QUART_UPDATE_URL", "http://updates.test"), ("QUART_UPDATE_PUBKEY", "k")])).is_err());
        assert!(build_config(env(&[("QUART_UPDATE_URL", "https://updates.test")])).unwrap_err().contains("PUBKEY"));
        let ok = build_config(env(&[
            ("QUART_API_URL", "https://quart.app/"),
            ("QUART_UPDATE_URL", "https://updates.test/latest.json"),
            ("QUART_UPDATE_PUBKEY", "k"),
        ]))
        .unwrap();
        assert_eq!(ok.api_url, "https://quart.app");
        assert_eq!(ok.update.unwrap().public_key, "k");
    }

    #[test]
    fn only_development_reads_the_environment_at_run_time() {
        let local = env(&[("QUART_API_URL", "http://127.0.0.1:3200")]);
        assert_eq!(runtime_api_url("https://quart.app", false, &local), "https://quart.app");
        assert_eq!(runtime_api_url("https://quart.app", true, &local), "http://127.0.0.1:3200");
        assert_eq!(runtime_api_url("https://quart.app", true, env(&[("QUART_API_URL", "nope")])), "https://quart.app");
    }
}
