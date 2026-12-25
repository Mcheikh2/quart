//! The thumbnail download over real sockets (`apps/desktop/test/fetch-image.test.ts`).

mod common;

use std::time::Duration;

use common::{Reply, TestServer, answer, head};
use quart_core::ports::{FetchedImage, ImageFetcher};
use quart_core::testing::run;
use quart_sync::HttpImages;

const MAX: usize = 1000;
/// Longer than any test here may take: whoever waits for a body that never comes fails.
const LONG: Duration = Duration::from_secs(8);

async fn fetch(server: &TestServer, timeout: Duration) -> Result<FetchedImage, String> {
    let link = format!("{}/t?signature=s3cret", server.url);
    HttpImages::new(MAX, timeout).fetch(&link).await.map_err(|e| e.to_string())
}

#[test]
fn it_returns_the_type_and_bytes_of_a_small_image() {
    run(async {
        let server = TestServer::start(|_| answer(200, "image/webp", [1, 2, 3])).await;
        let image = fetch(&server, LONG).await.unwrap();
        assert_eq!(image, FetchedImage { content_type: "image/webp".into(), bytes: vec![1, 2, 3] });
        let sent = &server.requests()[0];
        assert_eq!((sent.method.as_str(), sent.path.as_str()), ("GET", "/t?signature=s3cret"));
        assert_eq!(sent.header("authorization"), None);

        // Exactly at the limit, and a type with parameters.
        let server = TestServer::start(|_| answer(200, "Image/PNG; x=y", [7; MAX])).await;
        assert_eq!(fetch(&server, LONG).await.unwrap().bytes.len(), MAX);
    });
}

#[test]
fn it_stops_reading_as_soon_as_a_body_of_unknown_length_passes_the_limit() {
    run(async {
        let server = TestServer::start(|_| Reply::Endless(head(200, &[("content-type", "image/webp")]))).await;
        assert_eq!(fetch(&server, LONG).await.unwrap_err(), "Thumbnail too large");
        // It hung up: the body would never have ended.
        server.connections_over(1).await;
    });
}

#[test]
fn a_declared_length_past_the_limit_or_anything_but_an_image_is_refused_without_the_body() {
    run(async {
        // Neither body ever comes.
        let big = head(200, &[("content-type", "image/webp"), ("content-length", "5000")]);
        let server = TestServer::start(move |_| Reply::Stall(big.clone())).await;
        assert_eq!(fetch(&server, LONG).await.unwrap_err(), "Thumbnail too large");
        server.connections_over(1).await;

        for headers in [vec![("content-type", "text/html; charset=utf-8")], vec![("content-type", "image/svg+xml")], vec![]] {
            let page = head(200, &headers);
            let server = TestServer::start(move |_| Reply::Stall(page.clone())).await;
            assert_eq!(fetch(&server, LONG).await.unwrap_err(), "The thumbnail is not an image");
            server.connections_over(1).await;
        }
    });
}

#[test]
fn an_error_answer_is_refused() {
    run(async {
        let server = TestServer::start(|_| answer(403, "text/plain", "nope")).await;
        assert_eq!(fetch(&server, LONG).await.unwrap_err(), "Thumbnail request answered 403");
    });
}

#[test]
fn it_gives_up_after_its_time_limit_and_never_names_the_link() {
    run(async {
        for bytes in [Vec::new(), head(200, &[("content-type", "image/webp")])] {
            let server = TestServer::start(move |_| Reply::Stall(bytes.clone())).await;
            assert_eq!(fetch(&server, Duration::from_millis(50)).await.unwrap_err(), "Thumbnail request timed out");
        }
        let server = TestServer::start(|_| Reply::Bytes(Vec::new())).await;
        assert_eq!(fetch(&server, LONG).await.unwrap_err(), "Thumbnail request failed");
    });
}
