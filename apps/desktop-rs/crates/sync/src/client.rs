//! The device API over HTTPS.

use std::rc::Rc;
use std::time::Duration;

use async_trait::async_trait;
use quart_core::api::*;
use quart_core::errors::{ClientError, ClientResult};
use quart_core::ports::QuartApi;
use quart_core::server_url::secure_url;
use reqwest::header::{ACCEPT, CONTENT_TYPE};
use reqwest::{Method, RequestBuilder, Response};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::http;

/// Far more than any answer of Quart's: a longer one isn't its own.
const MAX_ANSWER_BYTES: usize = 8 << 20;

pub struct ClientOptions {
    /// The server's address, read on every request (the person may change it while signed out).
    pub base_url: Rc<dyn Fn() -> String>,
    /// The device key, read on every request.
    pub token: Rc<dyn Fn() -> Option<String>>,
    pub timeout: Duration,
    /// For bytes put at a signed link.
    pub upload_timeout: Duration,
}

impl ClientOptions {
    /// With the app's own time limits: 30 s for a request, 120 s for an upload.
    pub fn new(base_url: impl Fn() -> String + 'static, token: impl Fn() -> Option<String> + 'static) -> Self {
        Self {
            base_url: Rc::new(base_url),
            token: Rc::new(token),
            timeout: Duration::from_secs(30),
            upload_timeout: Duration::from_secs(120),
        }
    }
}

pub struct QuartClient {
    options: ClientOptions,
}

impl QuartClient {
    pub fn new(options: ClientOptions) -> Self {
        Self { options }
    }

    /// A request to Quart, without the device key.
    fn request(&self, method: Method, path: &str) -> ClientResult<RequestBuilder> {
        let url = format!("{}{path}", (self.options.base_url)().trim_end_matches('/'));
        Ok(http_client()?.request(method, url).header(ACCEPT, "application/json"))
    }

    fn with_key(&self, request: RequestBuilder) -> RequestBuilder {
        match (self.options.token)() {
            Some(token) if !token.is_empty() => request.bearer_auth(token),
            _ => request,
        }
    }

    async fn get(&self, path: &str) -> ClientResult<Value> {
        self.answer(self.with_key(self.request(Method::GET, path)?)).await
    }

    async fn send_json(&self, method: Method, path: &str, body: &impl Serialize) -> ClientResult<Value> {
        self.answer(with_json(self.with_key(self.request(method, path)?), body)?).await
    }

    /// The answer's JSON (null when it isn't JSON), or the server's refusal.
    async fn answer(&self, request: RequestBuilder) -> ClientResult<Value> {
        let (ok, status, body) = self.exchange(request).await?;
        if ok {
            return Ok(body);
        }
        match error_code(&body) {
            Some(code) => Err(ClientError::api(status, code)),
            // It would sign the person out, so it must be Quart's own, which always says why: a
            // proxy's or a hotel's page doesn't.
            None if status == 401 => Err(unexpected()),
            None => Err(ClientError::api(status, "unknown")),
        }
    }

    async fn exchange(&self, request: RequestBuilder) -> ClientResult<(bool, u16, Value)> {
        let limit = self.options.timeout;
        let response = send(request, limit).await?;
        let status = response.status();
        let body = http::read_up_to(MAX_ANSWER_BYTES, response).await.map_err(|e| unanswered(&e, limit))?;
        let bytes = body.ok_or_else(unexpected)?;
        Ok((status.is_success(), status.as_u16(), serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }
}

#[async_trait(?Send)]
impl QuartApi for QuartClient {
    async fn ping(&self) -> ClientResult<()> {
        let (_, _, body) = self.exchange(self.request(Method::GET, "/api/v1/me")?).await?;
        error_code(&body).map(|_| ()).ok_or_else(unexpected)
    }

    async fn device_code(&self, request: &DeviceCodeRequest) -> ClientResult<DeviceLoginResponse> {
        check_device_code(request)?;
        let post = self.request(Method::POST, "/api/v1/auth/device-code")?;
        read(self.answer(with_json(post, request)?).await?)
    }

    async fn me(&self) -> ClientResult<MeResponse> {
        read(self.get("/api/v1/me").await?)
    }

    async fn own_summary(&self) -> ClientResult<OwnSummary> {
        read(self.get("/api/v1/me/summary").await?)
    }

    async fn upsert_entry(&self, id: &str, body: &EntryUpsert) -> ClientResult<EntryDto> {
        check_id(id, "entry id")?;
        check_entry(body)?;
        read_with(self.send_json(Method::PUT, &format!("/api/v1/entries/{id}"), body).await?, "endedAt")
    }

    async fn get_entry(&self, id: &str) -> ClientResult<EntryDto> {
        check_id(id, "entry id")?;
        read_with(self.get(&format!("/api/v1/entries/{id}")).await?, "endedAt")
    }

    async fn running(&self) -> ClientResult<RunningEntryResponse> {
        read_with(self.get("/api/v1/entries/running").await?, "entry")
    }

    async fn upload_blocks(&self, blocks: &[BlockUpload]) -> ClientResult<BlocksUploadResponse> {
        check_blocks(blocks)?;
        let mut blocks = blocks.to_vec();
        for app in blocks.iter_mut().flat_map(|b| &mut b.apps) {
            app.name = app.name.trim().to_owned();
        }
        read_with(self.send_json(Method::POST, "/api/v1/blocks", &json!({ "blocks": blocks })).await?, "rejected")
    }

    async fn heartbeat(&self, platform: Platform) -> ClientResult<()> {
        self.send_json(Method::POST, "/api/v1/heartbeat", &json!({ "platform": platform })).await.map(|_| ())
    }

    async fn request_screenshot_upload(&self, request: &ScreenshotUploadRequest) -> ClientResult<ScreenshotUploadResponse> {
        check_screenshot_upload(request)?;
        read(self.send_json(Method::POST, "/api/v1/screenshots/upload-url", request).await?)
    }

    async fn put_object(&self, to: &SignedUpload, bytes: Vec<u8>) -> ClientResult<()> {
        // The screen of a person, over plain http, is for anyone on the way to see.
        let url = secure_url(&to.url).ok_or_else(|| ClientError::Validation("Invalid upload link".into()))?;
        let mut put = http_client()?.put(url);
        for (name, value) in &to.headers {
            put = put.header(name, value);
        }
        let status = send(put.body(bytes), self.options.upload_timeout).await?.status();
        if status.is_success() { Ok(()) } else { Err(ClientError::api(status.as_u16(), "upload_failed")) }
    }

    async fn register_screenshot(&self, request: &ScreenshotRegisterRequest) -> ClientResult<ScreenshotDto> {
        check_screenshot_register(request)?;
        read(self.send_json(Method::POST, "/api/v1/screenshots", request).await?)
    }

    async fn list_screenshots(&self, day: &str) -> ClientResult<Vec<ScreenshotDto>> {
        let day: String = url::form_urlencoded::byte_serialize(day.as_bytes()).collect();
        read(self.get(&format!("/api/v1/screenshots?day={day}")).await?)
    }

    async fn delete_screenshot(&self, id: &str) -> ClientResult<ScreenshotDeleteResponse> {
        check_id(id, "screenshot id")?;
        let delete = self.request(Method::DELETE, &format!("/api/v1/screenshots/{id}"))?;
        read(self.answer(self.with_key(delete)).await?)
    }
}

/// `deviceCodeSchema`: each value is 32 bytes in base64url.
fn check_device_code(request: &DeviceCodeRequest) -> ClientResult<()> {
    let ok = |text: &str| text.len() == 43 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok(&request.code) && ok(&request.verifier) {
        Ok(())
    } else {
        Err(ClientError::Validation("Invalid device code request".into()))
    }
}

/// Every message here is our own: reqwest's name the address, and a signed link is a secret.
fn failed() -> ClientError {
    ClientError::network("Network request failed")
}

fn unexpected() -> ClientError {
    ClientError::network("Unexpected answer from the server")
}

fn unanswered(e: &reqwest::Error, limit: Duration) -> ClientError {
    if e.is_timeout() { ClientError::network(format!("Request timed out after {} ms", limit.as_millis())) } else { failed() }
}

fn http_client() -> ClientResult<reqwest::Client> {
    http::client().ok_or_else(failed)
}

fn with_json(request: RequestBuilder, body: &impl Serialize) -> ClientResult<RequestBuilder> {
    let bytes = serde_json::to_vec(body).map_err(|_| ClientError::Validation("Invalid request".into()))?;
    Ok(request.header(CONTENT_TYPE, "application/json").body(bytes))
}

/// `limit` holds until the whole body is read.
async fn send(request: RequestBuilder, limit: Duration) -> ClientResult<Response> {
    let response = request.timeout(limit).send().await.map_err(|e| unanswered(&e, limit))?;
    // Neither Quart nor its file store redirects: something else on the network answered.
    if response.status().is_redirection() { Err(unexpected()) } else { Ok(response) }
}

/// The `{ error }` code of an answer.
fn error_code(body: &Value) -> Option<&str> {
    body.get("error")?.as_str()
}

fn read<T: DeserializeOwned>(body: Value) -> ClientResult<T> {
    serde_json::from_value(body).map_err(|_| unexpected())
}

/// For an answer whose `field` changes its meaning: the types read a missing one as "none", and an
/// answer without it isn't Quart's.
fn read_with<T: DeserializeOwned>(body: Value, field: &str) -> ClientResult<T> {
    if body.get(field).is_none() { Err(unexpected()) } else { read(body) }
}
