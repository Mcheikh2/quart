//! The device API over HTTPS.

use std::rc::Rc;
use std::time::Duration;

use async_trait::async_trait;
use quart_core::api::*;
use quart_core::errors::ClientResult;
use quart_core::ports::QuartApi;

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
}

#[async_trait(?Send)]
#[expect(unused_variables, reason = "not written yet")]
impl QuartApi for QuartClient {
    async fn ping(&self) -> ClientResult<()> {
        let _ = &self.options;
        todo!()
    }
    async fn device_code(&self, request: &DeviceCodeRequest) -> ClientResult<DeviceLoginResponse> {
        todo!()
    }
    async fn me(&self) -> ClientResult<MeResponse> {
        todo!()
    }
    async fn own_summary(&self) -> ClientResult<OwnSummary> {
        todo!()
    }
    async fn upsert_entry(&self, id: &str, body: &EntryUpsert) -> ClientResult<EntryDto> {
        todo!()
    }
    async fn get_entry(&self, id: &str) -> ClientResult<EntryDto> {
        todo!()
    }
    async fn running(&self) -> ClientResult<RunningEntryResponse> {
        todo!()
    }
    async fn upload_blocks(&self, blocks: &[BlockUpload]) -> ClientResult<BlocksUploadResponse> {
        todo!()
    }
    async fn heartbeat(&self, platform: Platform) -> ClientResult<()> {
        todo!()
    }
    async fn request_screenshot_upload(&self, request: &ScreenshotUploadRequest) -> ClientResult<ScreenshotUploadResponse> {
        todo!()
    }
    async fn put_object(&self, to: &SignedUpload, bytes: Vec<u8>) -> ClientResult<()> {
        todo!()
    }
    async fn register_screenshot(&self, request: &ScreenshotRegisterRequest) -> ClientResult<ScreenshotDto> {
        todo!()
    }
    async fn list_screenshots(&self, day: &str) -> ClientResult<Vec<ScreenshotDto>> {
        todo!()
    }
    async fn delete_screenshot(&self, id: &str) -> ClientResult<ScreenshotDeleteResponse> {
        todo!()
    }
}
