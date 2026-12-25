//! The interfaces between the tracker and everything outside it: the server, Windows, the
//! browser. `quart-sync`, `quart-os` and `quart-signin` implement them; tests use fakes.

use std::collections::HashMap;
use std::io;
use std::rc::Rc;

use async_trait::async_trait;

use crate::api::{
    BlockUpload, BlocksUploadResponse, DeviceCodeRequest, DeviceInfo, DeviceLoginResponse, EntryDto, EntryUpsert, MeResponse,
    OwnSummary, Platform, RunningEntryResponse, ScreenshotDeleteResponse, ScreenshotDto, ScreenshotRegisterRequest,
    ScreenshotUploadRequest, ScreenshotUploadResponse, SignedUpload,
};
use crate::errors::ClientResult;
use crate::schedule::Guard;
use crate::time::Ms;

/// A failure of the computer (a window that can't be read, an encoder that gave up), for the log.
pub type PortError = Box<dyn std::error::Error + Send + Sync>;

/// Where the app writes what went wrong. Never a token, a link, a window title or anything typed.
pub type Log = Rc<dyn Fn(&str)>;

/// A new random id (tests count instead).
pub type NewId = Rc<dyn Fn() -> String>;
/// A random number, 0 <= r < 1.
pub type Rand = Rc<dyn Fn() -> f64>;

/* ---------- the server ---------- */

/// Every call of the device API. A request that fails its checks is `Validation` and is not sent.
#[async_trait(?Send)]
pub trait QuartApi {
    /// Whether a Quart server answers at all, asked without a device key. Any answer of Quart's own
    /// will do (it is a refusal); a network that shows its own page instead is a `Network` error.
    async fn ping(&self) -> ClientResult<()>;
    /// Trades the browser's single-use code for a device key and `me`. Sent without a device key.
    async fn device_code(&self, request: &DeviceCodeRequest) -> ClientResult<DeviceLoginResponse>;
    async fn me(&self) -> ClientResult<MeResponse>;
    async fn own_summary(&self) -> ClientResult<OwnSummary>;
    async fn upsert_entry(&self, id: &str, body: &EntryUpsert) -> ClientResult<EntryDto>;
    async fn get_entry(&self, id: &str) -> ClientResult<EntryDto>;
    async fn running(&self) -> ClientResult<RunningEntryResponse>;
    async fn upload_blocks(&self, blocks: &[BlockUpload]) -> ClientResult<BlocksUploadResponse>;
    async fn heartbeat(&self, platform: Platform) -> ClientResult<()>;
    async fn request_screenshot_upload(&self, request: &ScreenshotUploadRequest) -> ClientResult<ScreenshotUploadResponse>;
    /// Puts the bytes at a signed link (the file store, not Quart: no device key goes there).
    async fn put_object(&self, to: &SignedUpload, bytes: Vec<u8>) -> ClientResult<()>;
    async fn register_screenshot(&self, request: &ScreenshotRegisterRequest) -> ClientResult<ScreenshotDto>;
    /// `day` is `YYYY-MM-DD`.
    async fn list_screenshots(&self, day: &str) -> ClientResult<Vec<ScreenshotDto>>;
    async fn delete_screenshot(&self, id: &str) -> ClientResult<ScreenshotDeleteResponse>;
}

/// A fetched image: what the server said it is, and its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedImage {
    pub content_type: String,
    pub bytes: Vec<u8>,
}

/// Downloads a screenshot's thumbnail from its signed link, bounded in time and size.
#[async_trait(?Send)]
pub trait ImageFetcher {
    async fn fetch(&self, url: &str) -> Result<FetchedImage, PortError>;
}

/// Encrypts what is kept on the disk, for this person on this computer only.
pub trait SecretCipher {
    /// False when it can't be done here: nothing secret may be written then.
    fn available(&self) -> bool;
    fn encrypt(&self, plain: &[u8]) -> Result<Vec<u8>, PortError>;
    fn decrypt(&self, sealed: &[u8]) -> Result<Vec<u8>, PortError>;
}

/// Where the device key lives.
#[async_trait(?Send)]
pub trait TokenHolder {
    async fn load(&self) -> io::Result<Option<String>>;
    async fn save(&self, token: &str) -> io::Result<()>;
    async fn clear(&self) -> io::Result<()>;
    /// False when the key can't be encrypted here: it is kept in memory only.
    fn persistent(&self) -> bool;
}

/* ---------- signing in ---------- */

/// What the browser hands back once the person approved this computer.
pub type SignInGrant = DeviceCodeRequest;

/// Why a browser sign-in ended without a grant.
#[derive(Debug, thiserror::Error)]
pub enum SignInStop {
    /// The person gave up (here or in the browser), or left the page open too long.
    #[error("the sign-in was closed")]
    Cancelled,
    #[error("{0}")]
    Failed(PortError),
}

/// The sign-in, which happens in the person's own browser.
#[async_trait(?Send)]
pub trait SignInSource {
    /// Opens the browser on Quart's page for connecting this computer and waits for the answer.
    async fn request(&self, device: &DeviceInfo) -> Result<SignInGrant, SignInStop>;
    /// Opens the same page again (the person closed the tab). Nothing without a request running.
    fn reopen(&self);
    /// Ends the request running, as `Cancelled`.
    fn cancel(&self);
}

/* ---------- the computer ---------- */

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum InputKind {
    Keyboard,
    Mouse,
}

/// Tells that a key or the mouse was used, and when. Which key, and where, is never read.
pub type OnInput = Rc<dyn Fn(InputKind, Ms)>;

pub trait InputHook {
    /// Calls `on_input` on the engine's thread, at most once per second and kind, until `stop`.
    /// Already started: nothing changes.
    fn start(&self, on_input: OnInput) -> Result<(), PortError>;
    fn stop(&self);
}

/// The window in front.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppSample {
    pub app: String,
    /// `None` unless the title was asked for.
    pub title: Option<String>,
}

#[async_trait(?Send)]
pub trait WindowSampler {
    /// `None` when no window can be named. The title is read only with `include_title`.
    async fn sample(&self, include_title: bool) -> Option<AppSample>;
}

/// Where a display lies on the desktop, in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayInfo {
    pub id: String,
    pub bounds: Bounds,
}

/// A captured display: 4 bytes per pixel (blue, green, red, unused), rows from the top, no padding.
#[derive(Clone)]
pub struct DisplayImage {
    pub width: u32,
    pub height: u32,
    pub bgrx: Vec<u8>,
}

#[derive(Default)]
pub struct Capture {
    pub displays: Vec<DisplayInfo>,
    /// By display id. A display that couldn't be captured has none.
    pub images: HashMap<String, DisplayImage>,
}

#[async_trait(?Send)]
pub trait ScreenCapturer {
    async fn capture_all(&self) -> Result<Capture, PortError>;
}

/// Where one display goes in the composed picture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tile {
    pub id: String,
    pub left: u32,
    pub top: u32,
    pub width: u32,
    pub height: u32,
}

/// All displays in one picture, as they lie on the desk.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CompositeLayout {
    pub width: u32,
    pub height: u32,
    pub scale: f64,
    pub tiles: Vec<Tile>,
}

/// The picture and its thumbnail, as WebP, within the server's size limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedShot {
    pub full: Vec<u8>,
    pub thumb: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

#[async_trait(?Send)]
pub trait ShotEncoder {
    async fn encode(
        &self,
        images: HashMap<String, DisplayImage>,
        layout: CompositeLayout,
        blur: bool,
    ) -> Result<EncodedShot, PortError>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PowerEvent {
    Suspend,
    Resume,
    LockScreen,
    UnlockScreen,
}

pub trait PowerMonitor {
    /// Calls `listener` on the engine's thread with each event until the guard is dropped.
    fn listen(&self, listener: Rc<dyn Fn(PowerEvent)>) -> Guard;
}

/// A permission macOS asks the person for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PermissionKind {
    /// Screen Recording: screenshots and window titles.
    Screen,
    /// Accessibility: counting keyboard and mouse activity.
    Input,
}

/// macOS only: Windows asks for nothing, and the tracker is given none.
pub trait Permissions {
    /// The permissions that stand in the way of tracking (the screen first).
    fn missing(&self) -> Result<Vec<PermissionKind>, PortError>;
}

/// Opens a page in the person's browser.
pub type OpenUrl = Rc<dyn Fn(&str) -> Result<(), PortError>>;
