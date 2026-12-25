//! Screenshots: taken at the planned moments, held until no idle decision can discard them, then
//! queued. Real screen images never stay on the disk longer than they must.

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::future::join_all;
use quart_core::api::{MAX_THUMB_BYTES, ScreenshotDto, block_of};
use quart_core::fs::remove_with_retry;
use quart_core::ids::{id_key, same_id};
use quart_core::outbox::{OpPayload, OutboxOp, ShotOp, read_outbox_file};
use quart_core::ports::PortError;
use quart_core::server_url::secure_url;
use quart_core::time::{Ms, iso, parse_iso};
use quart_tracking::layout_composite;

use crate::Tracker;
use crate::cache::LastShots;
use crate::notices::Notice;

const SHOTS_DIR: &str = "pending-shots";
const MAX_SHOT_WIDTH: u32 = 1920;
const THUMB_TYPES: [&str; 3] = ["image/webp", "image/png", "image/jpeg"];
/// Display counts kept for this device's latest screenshots.
const MAX_REMEMBERED_SHOTS: usize = 50;

/// The screenshot moments still to come in one block.
pub(crate) struct ShotPlan {
    pub block: Ms,
    pub times: Vec<Ms>,
    pub taken: u8,
}

/// A screenshot written to pending-shots/ but not queued yet: it waits until no idle decision can
/// still discard it.
pub(crate) struct HeldShot {
    pub taken_at: Ms,
    pub block: Ms,
    /// `None` while the capture is still being encoded.
    op: RefCell<Option<ShotOp>>,
    dropped: Cell<bool>,
}

struct Thumb {
    shot_id: String,
    data_url: String,
}

#[derive(Default)]
pub(crate) struct Shots {
    pub plan: RefCell<Option<ShotPlan>>,
    capturing: Cell<bool>,
    held: RefCell<Vec<Rc<HeldShot>>>,
    /// The person closed the notice of a failed capture: quiet until one works again.
    pub notice_muted: Cell<bool>,
    /// The day's screenshots, as the server lists them.
    pub listed: RefCell<Vec<ScreenshotDto>>,
    /// The last thumbnail fetched.
    thumb: RefCell<Option<Thumb>>,
    /// How many displays each of this device's latest screenshots shows, by lower-case id.
    displays: RefCell<Vec<(String, usize)>>,
}

impl Shots {
    /// Moments that passed while not tracking are skipped, never caught up.
    pub fn skip_before(&self, at: Ms) {
        if let Some(plan) = self.plan.borrow_mut().as_mut() {
            plan.times.retain(|time| *time >= at);
        }
    }

    /// When a screenshot is due now: how many of the block that makes. A moment that has come is
    /// used up either way.
    fn take_due(&self, now: Ms, cap: u8) -> Option<u8> {
        let mut plan = self.plan.borrow_mut();
        let plan = plan.as_mut().filter(|plan| plan.block == block_of(now))?;
        let planned = plan.times.len();
        plan.times.retain(|time| *time > now);
        if plan.times.len() == planned || plan.taken >= cap {
            return None;
        }
        plan.taken += 1;
        Some(plan.taken)
    }

    pub fn find(&self, id: &str) -> Option<ScreenshotDto> {
        self.listed.borrow().iter().find(|shot| same_id(&shot.id, id)).cloned()
    }

    /// The latest one of the day.
    pub fn latest(&self) -> Option<ScreenshotDto> {
        let listed = self.listed.borrow();
        // The first of those taken at the same instant, as the server orders them.
        listed.iter().rev().max_by_key(|shot| parse_iso(&shot.taken_at)).cloned()
    }

    /// How many displays a screenshot this device took shows (the most recent ones only).
    pub fn displays_of(&self, id: &str) -> Option<usize> {
        let key = id_key(id);
        self.displays.borrow().iter().find(|(id, _)| *id == key).map(|(_, count)| *count)
    }

    fn remember_displays(&self, id: &str, count: usize) {
        let mut displays = self.displays.borrow_mut();
        displays.push((id_key(id), count));
        let old = displays.len().saturating_sub(MAX_REMEMBERED_SHOTS);
        displays.drain(..old);
    }

    /// What the server told the person signed in.
    pub fn forget_server_list(&self) {
        self.listed.borrow_mut().clear();
        self.thumb.take();
    }

    /// Everything of the previous person's.
    pub fn forget_plan_and_server_list(&self) {
        self.plan.take();
        self.displays.borrow_mut().clear();
        self.forget_server_list();
    }

    fn forget_held(&self, shot: &Rc<HeldShot>) {
        self.held.borrow_mut().retain(|held| !Rc::ptr_eq(held, shot));
    }

    fn known_thumb(&self, id: &str) -> Option<String> {
        self.thumb.borrow().as_ref().filter(|thumb| same_id(&thumb.shot_id, id)).map(|thumb| thumb.data_url.clone())
    }
}

/// The image as a `data:` URL, when it is one the window may show.
fn thumb_data_url(content_type: &str, bytes: &[u8]) -> Option<String> {
    let kind = content_type.split(';').next()?.trim().to_lowercase();
    let fits = THUMB_TYPES.contains(&kind.as_str()) && (1..=MAX_THUMB_BYTES).contains(&bytes.len());
    fits.then(|| format!("data:{kind};base64,{}", BASE64.encode(bytes)))
}

impl Tracker {
    /* ---------- taking them ---------- */

    pub(crate) fn maybe_capture(self: &Rc<Self>, now: Ms) {
        if !self.sensing.is_on() || self.power.locked.get() || self.shots.capturing.get() {
            return;
        }
        let Some(taken) = self.shots.take_due(now, self.company.shot_cap()) else { return };
        self.shots.capturing.set(true);
        let block_start = iso(block_of(now));
        self.update_cache(|cache| cache.last_shots = Some(LastShots { block_start, taken }));
        let this = self.clone();
        self.bg(async move {
            this.capture(now).await;
            this.shots.capturing.set(false);
        });
    }

    async fn capture(self: &Rc<Self>, at: Ms) {
        let shot = Rc::new(HeldShot { taken_at: at, block: block_of(at), op: RefCell::default(), dropped: Cell::default() });
        self.shots.held.borrow_mut().push(shot.clone());
        let mut files = Vec::new();
        if let Err(e) = self.take_shot(&shot, &mut files).await {
            self.shots.forget_held(&shot);
            self.remove_files(files).await;
            self.log(&format!("Screen capture failed: {e}"));
            if !self.shots.notice_muted.get() {
                self.add_notice(Notice::CaptureFailed);
            }
        }
    }

    /// `files`: what may be on the disk by now, for the caller to remove when this fails.
    async fn take_shot(&self, shot: &HeldShot, files: &mut Vec<PathBuf>) -> Result<(), PortError> {
        let deps = &self.deps;
        let mut capture = deps.capturer.capture_all().await?;
        capture.displays.retain(|display| capture.images.contains_key(&display.id));
        let layout = layout_composite(&capture.displays, MAX_SHOT_WIDTH);
        let displays = layout.tiles.len();
        if displays == 0 {
            return Err("No display could be captured".into());
        }
        let blurred = self.company.blur();
        let encoded = deps.encoder.encode(capture.images, layout, blurred).await?;
        let id = (deps.new_id)();
        let dir = self.data_path(SHOTS_DIR);
        let (full_path, thumb_path) = (dir.join(format!("{id}.webp")), dir.join(format!("{id}-thumb.webp")));
        deps.fs.create_dir_all(&dir).await?;
        *files = vec![full_path.clone(), thumb_path.clone()];
        deps.fs.write(&full_path, &encoded.full, false).await?;
        deps.fs.write(&thumb_path, &encoded.thumb, false).await?;
        if shot.dropped.get() {
            self.remove_files(std::mem::take(files)).await;
            return Ok(());
        }
        self.shots.remember_displays(&id, displays);
        let (block_start, taken_at) = (iso(shot.block), iso(shot.taken_at));
        shot.op.replace(Some(ShotOp { screenshot_id: id, block_start, taken_at, blurred, full_path, thumb_path }));
        self.shots.notice_muted.set(false);
        Ok(())
    }

    /* ---------- holding and queueing them ---------- */

    /// Queues the held screenshots no idle decision can discard any more.
    pub(crate) async fn release_held(self: &Rc<Self>) {
        let Some(session) = self.session() else { return };
        let mut ready = Vec::new();
        let held = self.shots.held.borrow().clone();
        for shot in held.iter().filter(|shot| !shot.dropped.get() && self.decided_at(shot.taken_at)) {
            // `None`: still being encoded.
            let op = shot.op.borrow().clone();
            if let Some(op) = op {
                self.shots.forget_held(shot);
                ready.push((shot.block, op));
            }
        }
        let mut queued = false;
        for (block, op) in ready {
            let files = vec![op.full_path.clone(), op.thumb_path.clone()];
            if self.blocks.is_deleted(block) {
                self.remove_files(files).await;
                continue;
            }
            match session.outbox.enqueue(OutboxOp::screenshot(op)).await {
                Ok(()) => queued = true,
                Err(e) => {
                    self.log(&format!("Could not queue a screenshot: {e}"));
                    self.remove_files(files).await;
                }
            }
        }
        if queued {
            self.bg(self.pump_sync());
        }
    }

    /// No idle decision, pending or still possible, can discard the instant `at`.
    fn decided_at(&self, at: Ms) -> bool {
        !self.prompt().is_some_and(|p| p.idle_since <= at) && !self.sensing.may_be_idle_before(at)
    }

    pub(crate) fn drop_held(self: &Rc<Self>, gone: impl Fn(&HeldShot) -> bool) {
        let mut dropped = Vec::new();
        self.shots.held.borrow_mut().retain(|shot| {
            let goes = gone(shot);
            if goes {
                dropped.push(shot.clone());
            }
            !goes
        });
        for shot in dropped {
            shot.dropped.set(true);
            if let Some(op) = shot.op.take() {
                let this = self.clone();
                self.bg(async move { this.remove_files(vec![op.full_path, op.thumb_path]).await });
            }
        }
    }

    /// Best effort, tried again while Windows holds a file; a leftover goes at the next launch
    /// (`sweep_shots`).
    pub(crate) async fn remove_files(&self, paths: Vec<PathBuf>) {
        join_all(paths.iter().map(|path| remove_with_retry(&*self.deps.fs, path))).await;
    }

    /// At launch, before anything is captured: deletes the files in pending-shots/ that no queued op
    /// refers to, in this outbox or a set-aside one (a crash while they waited for an idle decision,
    /// a delete an antivirus refused).
    pub(crate) async fn sweep_shots(&self) {
        let fs = &*self.deps.fs;
        let dir = self.data_path(SHOTS_DIR);
        // An error: no folder yet.
        let Ok(names) = fs.list(&dir).await else { return };
        let mut kept = HashSet::new();
        if let Some(session) = self.session() {
            keep_files_of(&session.outbox.list(), &mut kept);
        }
        for name in self.set_aside_files().await {
            match read_outbox_file(fs, &self.data_path(&name)).await {
                Ok(queue) => keep_files_of(&queue.map_or_else(Vec::new, |queue| queue.ops), &mut kept),
                Err(e) => {
                    // It may still refer to some: keep everything.
                    self.log(&format!("Could not read a set-aside queue; screenshot files were kept: {e}"));
                    return;
                }
            }
        }
        let gone = names.iter().filter(|name| !kept.contains(&name.to_lowercase())).map(|name| dir.join(name));
        self.remove_files(gone.collect()).await;
    }

    /* ---------- showing one ---------- */

    /// Downloaded here from its signed link: the window never goes to the network. Only images, at
    /// most `MAX_THUMB_BYTES`; the last one is kept. A missing thumbnail only leaves the drawn
    /// placeholder in the window, so no failure is told.
    pub(crate) async fn fetch_thumb(self: Rc<Self>, id: String) -> Option<String> {
        if !self.account.signed_in.get() {
            return None;
        }
        let shot = self.shots.find(&id)?;
        if let Some(known) = self.shots.known_thumb(&shot.id) {
            return Some(known);
        }
        let epoch = self.account.epoch.get();
        let link = secure_url(&shot.thumb_url)?;
        let image = self.deps.images.fetch(link.as_str()).await.ok()?;
        // Asked for by the previous session: never shown to the next person.
        if epoch != self.account.epoch.get() || !self.account.signed_in.get() {
            return None;
        }
        let data_url = thumb_data_url(&image.content_type, &image.bytes)?;
        self.shots.thumb.replace(Some(Thumb { shot_id: shot.id, data_url: data_url.clone() }));
        Some(data_url)
    }
}

/// Adds the lower-case names of the files these ops refer to.
fn keep_files_of(ops: &[OutboxOp], kept: &mut HashSet<String>) {
    let name = |path: &Path| path.file_name().map(|name| name.to_string_lossy().to_lowercase());
    for op in ops {
        if let OpPayload::Screenshot(shot) = &op.payload {
            kept.extend(name(&shot.full_path));
            kept.extend(name(&shot.thumb_path));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed(id: &str, taken_at: &str) -> ScreenshotDto {
        ScreenshotDto {
            id: id.into(),
            block_start: iso(0),
            taken_at: taken_at.into(),
            blurred: false,
            thumb_url: String::new(),
            deletable: true,
        }
    }

    #[test]
    fn a_planned_moment_is_used_once_and_never_past_the_cap() {
        let shots = Shots::default();
        shots.plan.replace(Some(ShotPlan { block: 0, times: vec![1_000, 2_000, 3_000], taken: 0 }));
        assert_eq!(shots.take_due(999, 3), None);
        assert_eq!(shots.take_due(1_000, 3), Some(1));
        assert_eq!(shots.take_due(1_500, 3), None);
        // The company allows no more: the moment passes.
        assert_eq!(shots.take_due(2_000, 1), None);
        assert_eq!(shots.take_due(2_500, 3), None);
        shots.skip_before(3_001);
        assert_eq!(shots.take_due(4_000, 3), None);
        // Two of three were taken before a restart: one is left.
        shots.plan.replace(Some(ShotPlan { block: 0, times: vec![1_000, 2_000], taken: 2 }));
        assert_eq!(shots.take_due(1_000, 3), Some(3));
        assert_eq!(shots.take_due(2_000, 3), None);
        // A plan of another block says nothing about this one.
        shots.plan.replace(Some(ShotPlan { block: 0, times: vec![1_000], taken: 0 }));
        assert_eq!(shots.take_due(700_000, 3), None);
    }

    #[test]
    fn the_last_screenshot_is_the_latest_taken() {
        let shots = Shots::default();
        assert_eq!(shots.latest(), None);
        shots.listed.replace(vec![
            listed("a", &iso(1_000)),
            listed("b", &iso(3_000)),
            listed("c", &iso(3_000)),
            listed("d", "?"),
        ]);
        assert_eq!(shots.latest().map(|s| s.id).as_deref(), Some("b"));
    }

    #[test]
    fn display_counts_are_kept_for_the_latest_screenshots_only() {
        let shots = Shots::default();
        for i in 0..=MAX_REMEMBERED_SHOTS {
            shots.remember_displays(&format!("SHOT-{i}"), i);
        }
        assert_eq!(shots.displays_of("shot-0"), None);
        assert_eq!(shots.displays_of("Shot-50"), Some(50));
    }

    #[test]
    fn only_a_small_image_becomes_a_thumbnail() {
        assert_eq!(thumb_data_url("image/webp", &[1, 2, 3]).as_deref(), Some("data:image/webp;base64,AQID"));
        assert_eq!(thumb_data_url(" Image/PNG ; charset=x", &[0]).as_deref(), Some("data:image/png;base64,AA=="));
        assert_eq!(thumb_data_url("text/html", &[60]), None);
        assert_eq!(thumb_data_url("image/webp", &[]), None);
        assert_eq!(thumb_data_url("image/webp", &vec![0; MAX_THUMB_BYTES + 1]), None);
    }
}
