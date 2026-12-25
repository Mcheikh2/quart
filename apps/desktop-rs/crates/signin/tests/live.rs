//! The whole way once, against a running Quart server and a real browser: run by hand.
//!
//! `QUART_LIVE_SERVER` is the server's address (http on this computer); the page's address is
//! written to the file `QUART_SIGN_IN_URL_FILE` names, for a browser that someone, or a script,
//! drives. Prints whether a device key came back, never the key.

mod common;

use std::rc::Rc;

use quart_core::api::{DeviceInfo, Platform};
use quart_core::ports::{SignInSource, SignInStop};
use quart_core::server_url::ServerSetting;
use quart_core::testing::run;
use quart_signin::BrowserSignIn;
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use url::Url;

#[test]
#[ignore = "needs a running server and a browser"]
fn the_browser_connects_this_computer() {
    let server = std::env::var("QUART_LIVE_SERVER").expect("QUART_LIVE_SERVER");
    let file = std::env::var("QUART_SIGN_IN_URL_FILE").expect("QUART_SIGN_IN_URL_FILE");
    run(async {
        let open_url = Rc::new(move |url: &str| std::fs::write(&file, url).map_err(Into::into));
        let sign_in = BrowserSignIn::new(Rc::new(ServerSetting::new(&server)), open_url);
        let device = DeviceInfo { device_name: "PC de Sara".into(), platform: Platform::Windows };
        let grant = match sign_in.request(&device).await {
            Ok(grant) => grant,
            Err(SignInStop::Cancelled) => return println!("cancelled"),
            Err(SignInStop::Failed(e)) => panic!("{e}"),
        };

        let exchange = async || {
            let address = Url::parse(&server).unwrap();
            let host = format!("{}:{}", address.host_str().unwrap(), address.port_or_known_default().unwrap());
            let body = format!(r#"{{"code":"{}","verifier":"{}"}}"#, grant.code, grant.verifier);
            let mut stream = TcpStream::connect(&host).await.unwrap();
            let request = format!(
                "POST /api/v1/auth/device-code HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(request.as_bytes()).await.unwrap();
            common::answer(&mut stream).await
        };
        let first = exchange().await;
        assert_eq!(common::status(&first), "200");
        assert!(first.contains(r#""token":""#) && first.contains(r#""me":{"#));
        let again = exchange().await;
        assert_eq!(common::status(&again), "401");
        println!("connected: a device key came back, and the code works no more");
    });
}
