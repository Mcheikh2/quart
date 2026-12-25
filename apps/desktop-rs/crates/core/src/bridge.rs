//! What the window shows, and what it can ask for. The window is a web page: this is its whole
//! view of the app, sent as JSON with every change. `ui/src/bridge.ts` holds the same types.

use serde::{Deserialize, Serialize};

use crate::api::{CompanyStatus, Platform, ScreenshotDto, TrackingProject, TrackingSettings};
use crate::i18n::Locale;
use crate::timer_state::TimerState;

/// What a notice is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeKind {
    /// The person tracks on another device.
    OtherDevice,
    /// The server keeps refusing this timer's stop.
    StopRejected,
    /// The queue's file was unreadable and was moved aside.
    OutboxCorrupt,
    CaptureFailed,
    /// A start was refused because a sign-in or sign-out is running.
    AccountBusy,
    MacPermissions,
    CompanyReadOnly,
    CompanySuspended,
    /// The server closed this device's session.
    SignedOut,
    /// Changes the server refused for good.
    Dropped,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppNotice {
    pub id: String,
    pub kind: NoticeKind,
    /// Already in the view's language: the bold first line.
    pub title: String,
    /// Already in the view's language: the one-sentence body.
    pub text: String,
    /// The label of the notice's button, when it has one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
}

/// Why a command failed, for the window to pick the right message style.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BridgeErrorCode {
    /// The person gave up the sign-in: nothing to say.
    Cancelled,
    Unauthorized,
    Offline,
    Suspended,
    SignedIn,
    ChangesWaiting,
    InvalidUrl,
    SyncPending,
    BlockOpen,
    Locked,
    NotFound,
    Generic,
}

/// A command that failed: what to say, already in the view's language.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeFailure {
    pub error: String,
    pub code: BridgeErrorCode,
}

pub type BridgeResult = Result<(), BridgeFailure>;

/// A [`BridgeResult`] as the window reads it: `{ ok: true }` or `{ ok: false, error, code }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BridgeReply {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<BridgeErrorCode>,
}

impl From<BridgeResult> for BridgeReply {
    fn from(result: BridgeResult) -> Self {
        match result {
            Ok(()) => Self { ok: true, error: None, code: None },
            Err(f) => Self { ok: false, error: Some(f.error), code: Some(f.code) },
        }
    }
}

/// What the person chose when asked about an idle span.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IdleResolution {
    Keep,
    DiscardContinue,
    DiscardStop,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ViewUser {
    pub name: String,
    pub email: String,
    /// The same as the view's `locale`.
    pub locale: Locale,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewCompany {
    pub name: String,
    pub status: CompanyStatus,
    pub tracking: TrackingSettings,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewToday {
    pub worked_seconds: i64,
    /// The share of tracked seconds with input over the last 10 minutes (0 to 1), from this device.
    pub activity: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewWeek {
    pub worked_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdlePromptView {
    pub idle_since: String,
}

/// A project and task the timer can run on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub project_id: String,
    pub task_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppView {
    pub signed_in: bool,
    /// The sign-in page is open in the person's browser and the app waits for it.
    pub browser_sign_in: bool,
    /// The person's choice in the app, else their account's language, else the system's.
    pub locale: Locale,
    pub platform: Platform,
    pub user: Option<ViewUser>,
    pub company: Option<ViewCompany>,
    pub projects: Vec<TrackingProject>,
    pub timer: TimerState,
    pub today: ViewToday,
    pub week: ViewWeek,
    pub last_shot: Option<ScreenshotDto>,
    /// How many displays the last screenshot shows, when this device took it.
    pub last_shot_displays: Option<usize>,
    pub idle_prompt: Option<IdlePromptView>,
    pub notices: Vec<AppNotice>,
    pub online: bool,
    /// Changes waiting in the outbox.
    pub pending: usize,
    /// The last time the server was reached with nothing left to send; `None` while signed out.
    pub last_sync_at: Option<String>,
    /// False when Windows can't encrypt the session: the device key lives in memory only.
    pub persistent_session: bool,
    pub server_url: String,
    pub default_server_url: String,
    /// When this device's timer last stopped, and whether a company status change stopped it.
    pub last_stopped_at: Option<String>,
    pub last_stop_by_status: bool,
    /// The project and task the timer ran on last (the tray's "Start: …").
    pub last_selection: Option<Selection>,
    /// The seller's contact address, named in the suspended-company message.
    pub seller_contact: String,
}

impl AppView {
    /// The company can't track: read-only or suspended (by its status, or by its notice).
    pub fn tracking_blocked(&self) -> bool {
        self.company.as_ref().is_some_and(|c| c.status.is_frozen())
            || self.notices.iter().any(|n| matches!(n.kind, NoticeKind::CompanyReadOnly | NoticeKind::CompanySuspended))
    }
}
