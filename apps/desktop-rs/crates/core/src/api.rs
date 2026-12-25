//! The device API (`/api/v1`), as `packages/shared/src/api.ts` describes it: the types, and the
//! checks a request must pass before it is sent. That file is the contract; its comments say what
//! each answer means and what a client does with it.
//!
//! Reading is tolerant (unknown fields and unknown enum values are accepted), so an older app
//! keeps working against a newer server. Writing is strict: see the `check_*` functions.

use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::errors::ClientError;
use crate::i18n::Locale;
use crate::ids::{is_id, same_id};
use crate::time::{Ms, SECOND_MS, parse_iso};

pub const MAX_BLOCKS_PER_UPLOAD: usize = 50;
pub const MAX_APPS_PER_BLOCK: usize = 100;
pub const BLOCK_SECONDS: i64 = 600;
pub const BLOCK_MS: Ms = BLOCK_SECONDS * SECOND_MS;
/// Largest full screenshot (WebP, at most 1920 px wide) the server accepts, in bytes.
pub const MAX_SCREENSHOT_BYTES: usize = 2_000_000;
/// Largest thumbnail (WebP, 320 px wide), in bytes.
pub const MAX_THUMB_BYTES: usize = 200_000;

/// The start of the 10-minute block holding an instant.
pub fn block_of(at: Ms) -> Ms {
    at - at.rem_euclid(BLOCK_MS)
}

/// A string enum that keeps working when the server knows a value this build doesn't.
macro_rules! open_enum {
    ($(#[$meta:meta])* $name:ident { $($variant:ident = $text:literal,)+ } else $other:ident) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(from = "String", into = "&'static str")]
        pub enum $name { $($variant,)+ $other }

        impl $name {
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text,)+ Self::$other => "unknown" }
            }
        }
        impl From<String> for $name {
            fn from(text: String) -> Self {
                match text.as_str() { $($text => Self::$variant,)+ _ => Self::$other }
            }
        }
        impl From<$name> for &'static str {
            fn from(value: $name) -> Self { value.as_str() }
        }
    };
}

/* ---------- the device and the person ---------- */

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Windows,
    Macos,
}

/// The device a key is issued to: its name as the person sees it, and its platform.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub device_name: String,
    pub platform: Platform,
}

/// Body of `POST /api/v1/auth/device-code`: the single-use code the browser handed back, and the
/// secret that proves this app is the one that asked for it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceCodeRequest {
    pub code: String,
    pub verifier: String,
}

impl std::fmt::Debug for DeviceCodeRequest {
    /// Neither value may reach a log.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("DeviceCodeRequest { .. }")
    }
}

/// A new device key and the person's `me`.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct DeviceLoginResponse {
    pub token: String,
    pub me: MeResponse,
}

impl std::fmt::Debug for DeviceLoginResponse {
    /// The device key may not reach a log.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DeviceLoginResponse").field("me", &self.me).finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackingSettings {
    /// 0 to 3.
    #[serde(rename = "screenshotsPer10Min")]
    pub screenshots_per_10_min: u8,
    pub blur_screenshots: bool,
    pub idle_minutes: f64,
    pub track_window_titles: bool,
    #[serde(default)]
    pub track_full_urls: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrackingTask {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrackingProject {
    pub id: String,
    pub name: String,
    pub tasks: Vec<TrackingTask>,
}

open_enum! {
    /// Whether the company may track: `read_only` and `suspended` can't, anything else can.
    CompanyStatus {
        Trial = "trial",
        Active = "active",
        ReadOnly = "read_only",
        Suspended = "suspended",
    } else Unknown
}

impl CompanyStatus {
    /// The company can't track: the server refuses its writes.
    pub fn is_frozen(self) -> bool {
        matches!(self, Self::ReadOnly | Self::Suspended)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeUser {
    pub id: String,
    pub name: String,
    pub email: String,
    pub locale: Locale,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeMembership {
    pub id: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeCompany {
    #[serde(default)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub timezone: String,
    pub status: CompanyStatus,
    pub tracking: TrackingSettings,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MeResponse {
    pub user: MeUser,
    #[serde(default)]
    pub membership: Option<MeMembership>,
    pub company: MeCompany,
    /// Active projects with their active tasks.
    pub projects: Vec<TrackingProject>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodaySummary {
    pub work_day: String,
    pub worked_seconds: i64,
    pub activity: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WeekSummary {
    pub worked_seconds: i64,
}

/// `GET /api/v1/me/summary`: the person's own totals.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OwnSummary {
    pub today: TodaySummary,
    pub week: WeekSummary,
}

/* ---------- entries ---------- */

open_enum! {
    /// What recorded an entry.
    EntrySource {
        Desktop = "desktop",
        Extension = "extension",
        Manual = "manual",
    } else Unknown
}

/// Body of `PUT /api/v1/entries/:id`; the id is generated by the client, which makes retries safe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryUpsert {
    pub project_id: String,
    pub task_id: Option<String>,
    pub started_at: String,
    /// `None` while the timer runs.
    pub ended_at: Option<String>,
    pub source: EntrySource,
}

/// The entry as the server stored it: `GET /api/v1/entries/:id`, and every PUT's answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryDto {
    pub id: String,
    pub project_id: String,
    pub task_id: Option<String>,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub source: EntrySource,
    #[serde(default)]
    pub work_day: String,
}

impl EntryDto {
    /// The same entry as a change to send.
    pub fn to_upsert(&self) -> EntryUpsert {
        EntryUpsert {
            project_id: self.project_id.clone(),
            task_id: self.task_id.clone(),
            started_at: self.started_at.clone(),
            ended_at: self.ended_at.clone(),
            source: self.source,
        }
    }
}

/// `GET /api/v1/entries/running`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunningEntryResponse {
    pub entry: Option<EntryDto>,
}

/// The running entry `tail` is what the server left of `stale` after a screenshot deletion cut
/// slots out of it while it ran: `stale` ends a whole number of 10-minute slots (at least one)
/// before `tail` starts, with the same project, task and source.
pub fn is_split_tail(tail: &EntryDto, stale: &EntryDto) -> bool {
    let (None, Some(stale_end)) = (&tail.ended_at, &stale.ended_at) else {
        return false;
    };
    let (Some(start), Some(end)) = (parse_iso(&tail.started_at), parse_iso(stale_end)) else {
        return false;
    };
    let gap = start - end;
    !same_id(&tail.id, &stale.id)
        && start % BLOCK_MS == 0
        && gap >= BLOCK_MS
        && gap % BLOCK_MS == 0
        && same_id(&tail.project_id, &stale.project_id)
        && same_task(tail.task_id.as_deref(), stale.task_id.as_deref())
        && tail.source == stale.source
}

/// The same task, or no task on both sides.
pub fn same_task(a: Option<&str>, b: Option<&str>) -> bool {
    same_id(a.unwrap_or(""), b.unwrap_or(""))
}

/* ---------- activity ---------- */

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageKind {
    App,
    Domain,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppUsageUpload {
    pub kind: UsageKind,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub seconds: i64,
}

/// One 10-minute block of `POST /api/v1/blocks`. Only counts of seconds with input are sent,
/// never what was typed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockUpload {
    pub entry_id: String,
    /// On a 10-minute UTC boundary.
    pub block_start: String,
    pub tracked_seconds: i64,
    pub active_seconds: i64,
    pub keyboard_seconds: i64,
    pub mouse_seconds: i64,
    pub idle_seconds: i64,
    pub apps: Vec<AppUsageUpload>,
}

open_enum! {
    /// Why one block of an upload was not stored.
    BlockRejectionCode {
        BlockOutsideEntry = "block_outside_entry",
        Validation = "validation",
        NotFound = "not_found",
        CompanyReadOnly = "company_read_only",
    } else Unknown
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockRejection {
    /// Position of the block in the request's `blocks`.
    pub index: usize,
    pub code: BlockRejectionCode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlocksUploadResponse {
    pub accepted: i64,
    #[serde(default)]
    pub rejected: Vec<BlockRejection>,
}

/* ---------- screenshots ---------- */

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotUploadRequest {
    pub screenshot_id: String,
    pub block_start: String,
    pub taken_at: String,
    pub bytes: usize,
    pub thumb_bytes: usize,
    pub blurred: bool,
}

/// A signed link, and the headers to send with the bytes.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedUpload {
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
}

impl std::fmt::Debug for SignedUpload {
    /// Whoever holds the link can use it: it may not reach a log.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SignedUpload { .. }")
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotUploadResponse {
    pub upload: SignedUpload,
    pub thumb_upload: SignedUpload,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotRegisterRequest {
    pub screenshot_id: String,
    pub block_start: String,
    pub taken_at: String,
    pub blurred: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotDto {
    pub id: String,
    pub block_start: String,
    pub taken_at: String,
    pub blurred: bool,
    /// Signed link to the thumbnail, valid for 5 minutes.
    pub thumb_url: String,
    /// The person may delete it: their current work day, and its block has ended.
    pub deletable: bool,
}

/// Answer of `DELETE /api/v1/screenshots/:id`: its whole 10-minute slot is cut out of the entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenshotDeleteResponse {
    #[serde(default)]
    pub removed_seconds: i64,
    /// The entries that changed, as stored now, oldest first.
    #[serde(default)]
    pub entries: Vec<EntryDto>,
    #[serde(default)]
    pub deleted_entry_ids: Vec<String>,
    /// The person's running entry after the change, or `None` when no timer runs.
    #[serde(default)]
    pub running_entry_id: Option<String>,
}

/* ---------- checks before sending ---------- */

fn invalid(what: &str) -> ClientError {
    ClientError::Validation(format!("Invalid {what}"))
}

fn ensure(ok: bool, what: &str) -> Result<(), ClientError> {
    if ok { Ok(()) } else { Err(invalid(what)) }
}

fn is_instant(text: &str) -> bool {
    parse_iso(text).is_some()
}

fn on_block_grid(text: &str) -> bool {
    parse_iso(text).is_some_and(|at| at.rem_euclid(BLOCK_MS) == 0)
}

/// Lengths are the server's: it counts UTF-16 units, as JavaScript does.
fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// `idSchema`.
pub fn check_id(id: &str, what: &str) -> Result<(), ClientError> {
    ensure(is_id(id), what)
}

/// `entryUpsertSchema`.
pub fn check_entry(body: &EntryUpsert) -> Result<(), ClientError> {
    ensure(
        is_id(&body.project_id)
            && body.task_id.as_deref().is_none_or(is_id)
            && is_instant(&body.started_at)
            && body.ended_at.as_deref().is_none_or(is_instant)
            && body.source != EntrySource::Unknown,
        "entry",
    )
}

/// `blockUploadSchema`.
pub fn check_block(b: &BlockUpload) -> Result<(), ClientError> {
    let counts = [b.active_seconds, b.keyboard_seconds, b.mouse_seconds, b.idle_seconds];
    ensure(
        is_id(&b.entry_id)
            && on_block_grid(&b.block_start)
            && (0..=BLOCK_SECONDS).contains(&b.tracked_seconds)
            && counts.iter().all(|n| (0..=b.tracked_seconds).contains(n))
            && b.apps.len() <= MAX_APPS_PER_BLOCK
            && b.apps.iter().all(|a| {
                (1..=2048).contains(&js_len(a.name.trim()))
                    && a.title.as_deref().is_none_or(|t| js_len(t) <= 1024)
                    && (0..=BLOCK_SECONDS).contains(&a.seconds)
            }),
        "blocks",
    )
}

/// `blocksUploadSchema`: up to 50 blocks, each 10-minute slot at most once.
pub fn check_blocks(blocks: &[BlockUpload]) -> Result<(), ClientError> {
    ensure(blocks.len() <= MAX_BLOCKS_PER_UPLOAD, "blocks")?;
    blocks.iter().try_for_each(check_block)?;
    let slots: HashSet<Option<Ms>> = blocks.iter().map(|b| parse_iso(&b.block_start)).collect();
    ensure(slots.len() == blocks.len(), "blocks")
}

/// `screenshotUploadSchema`.
pub fn check_screenshot_upload(r: &ScreenshotUploadRequest) -> Result<(), ClientError> {
    ensure(
        is_id(&r.screenshot_id)
            && on_block_grid(&r.block_start)
            && is_instant(&r.taken_at)
            && (1..=MAX_SCREENSHOT_BYTES).contains(&r.bytes)
            && (1..=MAX_THUMB_BYTES).contains(&r.thumb_bytes),
        "screenshot upload request",
    )
}

/// `screenshotRegisterSchema`.
pub fn check_screenshot_register(r: &ScreenshotRegisterRequest) -> Result<(), ClientError> {
    ensure(is_id(&r.screenshot_id) && on_block_grid(&r.block_start) && is_instant(&r.taken_at), "screenshot registration")
}

#[cfg(test)]
mod tests {
    use super::*;

    const E1: &str = "11111111-1111-4111-8111-111111111111";
    const E2: &str = "22222222-2222-4222-8222-222222222222";
    const P1: &str = "44444444-4444-4444-8444-444444444444";

    fn entry(id: &str, start: &str, end: Option<&str>) -> EntryDto {
        EntryDto {
            id: id.into(),
            project_id: P1.into(),
            task_id: None,
            started_at: format!("2026-11-08T{start}:00.000Z"),
            ended_at: end.map(|e| format!("2026-11-08T{e}:00.000Z")),
            source: EntrySource::Desktop,
            work_day: "2026-11-08".into(),
        }
    }

    fn block() -> BlockUpload {
        BlockUpload {
            entry_id: E1.into(),
            block_start: "2026-11-08T09:10:00.000Z".into(),
            tracked_seconds: 600,
            active_seconds: 300,
            keyboard_seconds: 100,
            mouse_seconds: 250,
            idle_seconds: 0,
            apps: vec![AppUsageUpload { kind: UsageKind::App, name: "Code".into(), title: None, seconds: 600 }],
        }
    }

    #[test]
    fn blocks_start_on_ten_minutes_whatever_the_sign() {
        assert_eq!(block_of(0), 0);
        assert_eq!(block_of(BLOCK_MS - 1), 0);
        assert_eq!(block_of(BLOCK_MS), BLOCK_MS);
        assert_eq!(block_of(-1), -BLOCK_MS);
    }

    #[test]
    fn a_newer_server_does_not_break_reading() {
        let me: MeResponse = serde_json::from_value(serde_json::json!({
            "user": { "id": E1, "name": "Sara", "email": "sara@demo.quart", "locale": "fr", "phone": "x" },
            "membership": { "id": "m1", "role": "auditor" },
            "company": { "id": "c1", "name": "Demo", "timezone": "Europe/Paris", "status": "archived", "plan": "pro",
                "tracking": { "screenshotsPer10Min": 1, "blurScreenshots": false, "idleMinutes": 5, "trackWindowTitles": false, "trackFullUrls": false } },
            "projects": [{ "id": P1, "name": "Site", "tasks": [], "colour": "blue" }],
        }))
        .unwrap();
        assert_eq!(me.company.status, CompanyStatus::Unknown);
        assert!(!me.company.status.is_frozen());
        assert_eq!(me.company.tracking.screenshots_per_10_min, 1);
    }

    #[test]
    fn an_entry_says_null_for_no_task_and_no_end() {
        let json = serde_json::to_value(entry(E1, "09:00", None).to_upsert()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "projectId": P1, "taskId": null, "startedAt": "2026-11-08T09:00:00.000Z", "endedAt": null, "source": "desktop" })
        );
    }

    #[test]
    fn a_split_tail_starts_whole_slots_after_the_cut_entry_ends() {
        let stale = entry(E1, "08:00", Some("09:10"));
        assert!(is_split_tail(&entry(E2, "09:20", None), &stale));
        assert!(is_split_tail(&entry(E2, "09:40", None), &stale));
        // Touching, off the grid, already closed, the same id, another project or source.
        assert!(!is_split_tail(&entry(E2, "09:10", None), &stale));
        assert!(!is_split_tail(&entry(E2, "09:25", None), &stale));
        assert!(!is_split_tail(&entry(E2, "09:20", Some("09:30")), &stale));
        assert!(!is_split_tail(&entry(E1, "09:20", None), &stale));
        assert!(!is_split_tail(&EntryDto { project_id: E2.into(), ..entry(E2, "09:20", None) }, &stale));
        assert!(!is_split_tail(&EntryDto { source: EntrySource::Extension, ..entry(E2, "09:20", None) }, &stale));
        assert!(!is_split_tail(&entry(E2, "09:20", None), &entry(E1, "08:00", None)));
    }

    #[test]
    fn blocks_are_checked_like_the_server_checks_them() {
        assert!(check_blocks(&[block()]).is_ok());
        assert!(check_blocks(&[]).is_ok());
        let bad = |change: fn(&mut BlockUpload)| {
            let mut b = block();
            change(&mut b);
            check_blocks(&[b]).is_err()
        };
        assert!(bad(|b| b.entry_id = "nope".into()));
        assert!(bad(|b| b.block_start = "2026-11-08T09:11:00.000Z".into()));
        assert!(bad(|b| b.tracked_seconds = 601));
        assert!(bad(|b| b.active_seconds = 601));
        assert!(bad(|b| b.idle_seconds = -1));
        assert!(bad(|b| b.apps[0].name = "  ".into()));
        assert!(bad(|b| b.apps[0].title = Some("x".repeat(1025))));
        assert!(bad(|b| b.apps = vec![b.apps[0].clone(); 101]));
        // One slot twice.
        assert!(check_blocks(&[block(), block()]).is_err());
    }

    #[test]
    fn secrets_never_show_in_debug_output() {
        let request = DeviceCodeRequest { code: "the-code".into(), verifier: "the-verifier".into() };
        let link = SignedUpload { url: "https://store.test/x?signature=s3cret".into(), headers: BTreeMap::new() };
        let text = format!("{request:?} {link:?}");
        assert!(!text.contains("the-") && !text.contains("s3cret"), "{text}");
    }
}
