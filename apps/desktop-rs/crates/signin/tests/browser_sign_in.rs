//! The sign-in through the browser, over real sockets.

mod common;

use std::time::Duration;

use common::{App, CODE, Ended, Page, SERVER, answer, header, status};
use futures_util::FutureExt;
use quart_core::ports::{SignInGrant, SignInSource, SignInStop};
use quart_core::testing::{run, yield_all};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::time::Instant;

fn grant(ended: Ended) -> SignInGrant {
    ended.unwrap_or_else(|stop| panic!("no grant: {stop}"))
}

fn is_cancelled(ended: &Ended) -> bool {
    matches!(ended, Err(SignInStop::Cancelled))
}

#[test]
fn opens_the_page_with_the_request_and_nothing_secret() {
    run(async {
        let app = App::new("https://example.com/quart");
        let (ended, page) = app.ask().await;
        assert_eq!(app.opened.borrow().len(), 1);
        assert_eq!(&page.address[..url::Position::AfterPath], "https://example.com/quart/connect");
        assert_eq!(page.query.len(), 5);
        assert!(page.port >= 1024);
        assert_eq!((page.query["device"].as_str(), page.query["platform"].as_str()), ("PC d'Anaïs & Co", "windows"));
        page.get(&page.connected()).await;
        let grant = grant(ended.await);
        assert_eq!((grant.code.as_str(), grant.verifier.len()), (CODE, 43));
        // The verifier stayed here: only its SHA-256 was in the address.
        assert!(!page.address.as_str().contains(&grant.verifier));
        assert_ne!(page.query["challenge"], grant.verifier);
        assert_ne!(page.state(), grant.verifier);
    });
}

#[test]
fn every_attempt_has_its_own_secrets() {
    run(async {
        let app = App::new(SERVER);
        let mut seen = Vec::new();
        for _ in 0..3 {
            let (ended, page) = app.ask().await;
            page.get(&page.connected()).await;
            seen.extend([page.state().to_owned(), page.query["challenge"].clone(), grant(ended.await).verifier]);
        }
        assert!(seen.iter().all(|s| s.len() == 43));
        seen.sort();
        seen.dedup();
        assert_eq!(seen.len(), 9);
    });
}

#[test]
fn connected_sends_the_browser_on_and_gives_the_code() {
    run(async {
        let app = App::new(SERVER);
        let (ended, page) = app.ask().await;
        let answer = page.get(&page.connected()).await;
        assert_eq!(status(&answer), "302");
        // The code leaves the address bar, and is not passed on.
        assert_eq!(header(&answer, "Location"), Some("https://quart.test/connect/done"));
        assert_eq!(header(&answer, "Cache-Control"), Some("no-store"));
        assert!(!answer.contains(CODE));
        assert_eq!(grant(ended.await).code, CODE);
        assert!(TcpStream::connect(("127.0.0.1", page.port)).await.is_err(), "it still listens");
    });
}

#[test]
fn cancelled_in_the_browser_ends_it_as_cancelled() {
    run(async {
        let app = App::new(SERVER);
        let (ended, page) = app.ask().await;
        let answer = page.get(&page.cancelled()).await;
        assert_eq!((status(&answer), header(&answer, "Location")), ("302", Some("https://quart.test/connect/done?cancelled")));
        assert!(is_cancelled(&ended.await));
        assert!(TcpStream::connect(("127.0.0.1", page.port)).await.is_err(), "it still listens");
    });
}

#[test]
fn anything_else_is_refused_and_it_keeps_listening() {
    run(async {
        let app = App::new(SERVER);
        let (mut ended, page) = app.ask().await;
        let (port, state) = (page.port, page.state());
        let host = format!("Host: 127.0.0.1:{port}");
        let good = page.connected();
        let wrong_state = format!("{}{}", if state.starts_with('A') { 'B' } else { 'A' }, &state[1..]);
        let refused: Vec<(&str, String)> = vec![
            // Another program, or another site through the browser: the state is not the one asked with.
            ("400", format!("GET /callback?code={CODE}&state={wrong_state} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET /callback?error=cancelled&state={wrong_state} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET /callback?code={CODE} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET /callback?code={CODE}&state= HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET /callback?code={CODE}&state={} HTTP/1.1\r\n{host}\r\n\r\n", &state[..42])),
            ("400", format!("GET /callback?code={CODE}&state={wrong_state}&state={state} HTTP/1.1\r\n{host}\r\n\r\n")),
            // The right state, with nothing the page would say.
            ("400", format!("GET /callback?state={state} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET /callback?code=short&state={state} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET /callback?code={CODE}&code={CODE}&state={state} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET /callback?code={CODE}&error=cancelled&state={state} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET /callback?error=other&state={state} HTTP/1.1\r\n{host}\r\n\r\n")),
            // Another page.
            ("404", format!("GET / HTTP/1.1\r\n{host}\r\n\r\n")),
            ("404", format!("GET /favicon.ico HTTP/1.1\r\n{host}\r\n\r\n")),
            ("404", format!("GET /callback/x?code={CODE}&state={state} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("404", format!("GET http://127.0.0.1:{port}{good} HTTP/1.1\r\n{host}\r\n\r\n")),
            // Another method.
            ("405", format!("POST {good} HTTP/1.1\r\n{host}\r\nContent-Length: 0\r\n\r\n")),
            ("405", format!("OPTIONS {good} HTTP/1.1\r\n{host}\r\n\r\n")),
            ("405", format!("HEAD {good} HTTP/1.1\r\n{host}\r\n\r\n")),
            // A name that was made to lead here (DNS rebinding), or no name at all.
            ("400", format!("GET {good} HTTP/1.1\r\nHost: evil.example\r\n\r\n")),
            ("400", format!("GET {good} HTTP/1.1\r\nHost: evil.example:{port}\r\n\r\n")),
            ("400", format!("GET {good} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n")),
            ("400", format!("GET {good} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")),
            ("400", format!("GET {good} HTTP/1.1\r\nHost: 127.0.0.1:{port}0\r\n\r\n")),
            ("400", format!("GET {good} HTTP/1.1\r\n{host}\r\nHost: evil.example\r\n\r\n")),
            ("400", format!("GET {good} HTTP/1.1\r\n\r\n")),
            // Not HTTP.
            ("400", "\r\n\r\n".to_owned()),
            ("400", format!("GET {good}\r\n{host}\r\n\r\n")),
            ("400", format!("GET {good} x HTTP/1.1\r\n{host}\r\n\r\n")),
            ("400", format!("GET {good} FTP/1.1\r\n{host}\r\n\r\n")),
        ];
        for (expected, request) in refused {
            let answer = page.send(request.as_bytes()).await;
            assert_eq!(status(&answer), expected, "{request}");
            assert!(answer.len() < 300, "a long answer to {request}");
            assert_eq!(header(&answer, "Location"), None);
        }
        assert_eq!(status(&page.send(b"GET /callback\xff HTTP/1.1\r\n\r\n").await), "400");
        assert!((&mut ended).now_or_never().is_none(), "it ended");

        page.get(&good).await;
        assert_eq!(grant(ended.await).code, CODE);
    });
}

#[test]
fn a_request_may_have_eight_kilobytes_and_no_more() {
    run(async {
        let app = App::new(SERVER);
        let (ended, page) = app.ask().await;
        let request = |padding: usize| {
            format!(
                "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nCookie: {}\r\n\r\n",
                page.connected(),
                page.port,
                "c".repeat(padding)
            )
        };
        let around = request(0).len();
        assert_eq!(status(&page.send(request(8192 - around + 1).as_bytes()).await), "431");
        assert_eq!(status(&page.send(request(500_000).as_bytes()).await), "431");
        assert_eq!(status(&page.send(request(8192 - around).as_bytes()).await), "302");
        grant(ended.await);
    });
}

#[test]
fn a_request_in_pieces_is_read_whole() {
    run(async {
        let app = App::new(SERVER);
        let (ended, page) = app.ask().await;
        let request = format!("GET {} HTTP/1.1\r\nhOsT:127.0.0.1:{}\r\n\r\n", page.connected(), page.port);
        let mut stream = page.connect().await;
        stream.set_nodelay(true).unwrap();
        for piece in request.as_bytes().chunks(17) {
            stream.write_all(piece).await.unwrap();
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert_eq!(status(&answer(&mut stream).await), "302");
        grant(ended.await);
    });
}

/// Chrome opens connections ahead of time, and another program may connect first and say nothing:
/// neither may keep the browser waiting.
#[test]
fn a_silent_connection_holds_nobody_up_and_is_let_go_after_five_seconds() {
    run(async {
        let app = App::new(SERVER);
        let (ended, page) = app.ask().await;
        let began = Instant::now();
        let mut silent = page.connect().await;
        let mut slow = page.connect().await;
        slow.write_all(b"GET /callback?code=").await.unwrap();
        // One that hangs up at once is not an answer either.
        drop(page.connect().await);

        assert_eq!(status(&page.get("/favicon.ico").await), "404");
        assert!(began.elapsed() < Duration::from_secs(1), "the silent ones were waited for");

        assert_eq!(status(&answer(&mut silent).await), "408");
        assert_eq!(status(&answer(&mut slow).await), "408");
        assert!((4_900..7_000).contains(&began.elapsed().as_millis()), "{:?}", began.elapsed());

        // And many of them at once leave room for the browser again.
        let crowd = futures_util::future::join_all((0..40).map(|_| page.connect())).await;
        assert_eq!(status(&page.get(&page.connected()).await), "302");
        grant(ended.await);
        drop(crowd);
    });
}

#[test]
fn cancel_ends_it_and_closes_the_port() {
    run(async {
        let app = App::new(SERVER);
        app.sign_in.cancel(); // nothing runs: nothing happens
        let (ended, page) = app.ask().await;
        app.sign_in.cancel();
        app.sign_in.cancel();
        assert!(is_cancelled(&ended.await));
        assert!(TcpStream::connect(("127.0.0.1", page.port)).await.is_err(), "it still listens");
        // The next attempt is not the one that was cancelled.
        let (ended, page) = app.ask().await;
        page.get(&page.connected()).await;
        grant(ended.await);
    });
}

#[test]
fn the_page_can_be_opened_again_while_it_waits() {
    run(async {
        let app = App::new(SERVER);
        app.sign_in.reopen();
        assert!(app.opened.borrow().is_empty());
        let (ended, page) = app.ask().await;
        app.sign_in.reopen();
        assert_eq!(*app.opened.borrow(), [page.address.as_str(), page.address.as_str()]);
        // A browser that can't be opened again doesn't end the wait: the first page may still answer.
        app.no_browser.set(true);
        app.sign_in.reopen();
        page.get(&page.connected()).await;
        grant(ended.await);
        app.sign_in.reopen();
        assert_eq!(app.opened.borrow().len(), 3);
    });
}

#[test]
fn it_waits_ten_minutes_at_most() {
    run(async {
        let app = App::new(SERVER);
        let (ended, page) = app.ask().await;
        // From here the clock jumps to the next thing anyone waits for.
        tokio::time::pause();
        let began = Instant::now();
        assert!(is_cancelled(&ended.await));
        // The wait began a few real milliseconds before the clock stopped.
        assert_eq!(began.elapsed().as_secs_f64().round(), 600.0);
        tokio::time::resume();
        assert!(TcpStream::connect(("127.0.0.1", page.port)).await.is_err(), "it still listens");
        app.sign_in.reopen();
        assert_eq!(app.opened.borrow().len(), 1);
    });
}

#[test]
fn a_browser_that_cannot_be_opened_is_a_failure_that_does_not_quote_the_address() {
    run(async {
        let app = App::new(SERVER);
        app.no_browser.set(true);
        let (ended, page) = app.ask().await;
        let Err(SignInStop::Failed(error)) = ended.await else { panic!("it should have failed") };
        assert!(error.to_string().contains("browser"), "{error}");
        for secret in [page.state(), &page.query["challenge"], "/connect"] {
            assert!(!format!("{error} {error:?}").contains(secret));
        }
        assert!(TcpStream::connect(("127.0.0.1", page.port)).await.is_err(), "it still listens");
        app.sign_in.reopen();
        assert_eq!(app.opened.borrow().len(), 1);
    });
}

#[test]
fn an_address_that_is_not_secure_is_never_opened() {
    run(async {
        let app = App::new("http://quart.example.com");
        let device = quart_core::api::DeviceInfo { device_name: "PC".into(), platform: quart_core::api::Platform::Windows };
        assert!(matches!(app.sign_in.request(&device).await, Err(SignInStop::Failed(_))));
        assert!(app.opened.borrow().is_empty());
    });
}

/// The tracker asks once at a time; should it ever ask twice, the page opened last is the one that counts.
#[test]
fn a_second_request_takes_the_place_of_the_first() {
    run(async {
        let app = App::new(SERVER);
        let (first, old) = app.ask().await;
        let (mut second, page) = app.ask().await;
        assert!(is_cancelled(&first.await));
        assert!(TcpStream::connect(("127.0.0.1", old.port)).await.is_err(), "the first still listens");
        assert_eq!(status(&page.get(&old.connected()).await), "400");
        yield_all().await;
        assert!((&mut second).now_or_never().is_none());
        app.sign_in.reopen();
        assert_eq!(app.opened.borrow().last().unwrap(), page.address.as_str());
        page.get(&page.connected()).await;
        grant(second.await);
    });
}

/// Whoever waited gave up (the app is closing): the port must not stay open behind it.
#[test]
fn dropping_the_request_closes_the_port() {
    run(async {
        let app = App::new(SERVER);
        let device = quart_core::api::DeviceInfo { device_name: "PC".into(), platform: quart_core::api::Platform::Windows };
        {
            let mut request = app.sign_in.request(&device);
            assert!((&mut request).now_or_never().is_none());
        }
        let page = Page::new(&app.opened.borrow()[0]);
        assert!(TcpStream::connect(("127.0.0.1", page.port)).await.is_err(), "it still listens");
        app.sign_in.reopen();
        assert_eq!(app.opened.borrow().len(), 1);
    });
}
