//! `Tracker: settings` (tracker.test.ts).

mod common;

use common::*;
use quart_core::api::{AppUsageUpload, MeResponse, UsageKind};
use quart_core::ports::AppSample;

/// The period of the settings refresh.
const SETTINGS: i64 = 10 * MIN;

fn sara_with_titles(on: bool) -> MeResponse {
    sara_with(|me| me.company.tracking.track_window_titles = on)
}

fn app(name: &str, seconds: i64) -> AppUsageUpload {
    AppUsageUpload { kind: UsageKind::App, name: name.into(), title: None, seconds }
}

#[test]
fn a_title_read_while_the_company_turns_titles_off_is_not_kept() {
    scenario(async |h| {
        give(&h.api.me, sara_with_titles(true));
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let computer = h.clone();
        h.sampler.0.once_async(move |include_title| {
            let h = computer.clone();
            Box::pin(async move {
                h.sample_calls.borrow_mut().push(SampleCall { at: h.time.now(), include_title });
                // While the window is being read, a settings refresh turns titles off.
                give(&h.api.me, sara_with_titles(false));
                h.time.fire(SETTINGS).await;
                Some(AppSample { app: "Secrets".into(), title: include_title.then(|| "secret.md".into()) })
            })
        });
        h.work_until("09:00:30").await; // the 09:00:05 sample is that one
        assert_eq!(h.sample_calls.borrow()[0], SampleCall { at: at("09:00:05"), include_title: true });
        // Titles come back on before the block is sent, so only the sample-time check protects it.
        give(&h.api.me, sara_with_titles(true));
        h.time.fire(SETTINGS).await;
        h.work_until("09:00:40").await;
        tr.stop().await.unwrap();
        h.settle().await;
        let apps = h.last_block("09:00:00").unwrap().apps;
        assert_eq!(apps.iter().find(|a| a.name == "Secrets"), Some(&app("Secrets", 5)));
        assert_eq!(apps.iter().find(|a| a.name == "Code").unwrap().title.as_deref(), Some("notes.md"));
    });
}

#[test]
fn titles_already_held_in_an_open_block_are_not_sent_once_titles_are_turned_off() {
    scenario(async |h| {
        give(&h.api.me, sara_with_titles(true));
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        h.work_until("09:01:00").await;
        assert!(h.sample_calls.borrow().iter().all(|s| s.include_title));
        give(&h.api.me, sara_with_titles(false));
        h.time.fire(SETTINGS).await;
        tr.stop().await.unwrap();
        h.settle().await;
        assert_eq!(h.last_block("09:00:00").unwrap().apps, [app("Code", 60)]);
    });
}

#[test]
fn a_settings_change_applies_from_the_next_block() {
    scenario(async |h| {
        h.time.set(at("09:03:00"));
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let more = sara_with(|me| {
            me.company.tracking.screenshots_per_10_min = 2;
            me.company.tracking.track_window_titles = true;
        });
        give(&h.api.me, more);
        h.work_until("09:13:30").await; // the 10-minute refresh ran at 09:13
        assert_eq!(h.api.me.count(), 2);
        h.work_until("09:29:00").await;

        let samples = h.sample_calls.borrow();
        let first_titled = samples.iter().filter(|s| s.include_title).map(|s| s.at).min().expect("a title read");
        assert!(first_titled >= at("09:20:00"));
        assert!(samples.iter().filter(|s| s.at >= at("09:20:05")).all(|s| s.include_title));
        // One shot in each block until 09:20, then two (rand 0.5: 4 min 30 and 5 min 30 in).
        assert_eq!(*h.capture_calls.borrow(), [at("09:05:00"), at("09:15:00"), at("09:24:30"), at("09:25:30")]);
    });
}

#[test]
fn privacy_reducing_settings_apply_at_once() {
    scenario(async |h| {
        h.time.set(at("09:03:00"));
        let before = sara_with(|me| {
            me.company.tracking.screenshots_per_10_min = 2;
            me.company.tracking.track_window_titles = true;
        });
        give(&h.api.me, before);
        let tr = h.boot().await;
        tr.start_timer(P1, None).await.unwrap();
        let after = sara_with(|me| {
            me.company.tracking.screenshots_per_10_min = 2;
            me.company.tracking.blur_screenshots = true;
        });
        give(&h.api.me, after);
        h.work_until("09:16:00").await; // refresh at 09:13, mid-block
        let samples = h.sample_calls.borrow();
        assert!(samples.iter().filter(|s| s.at > at("09:13:00")).all(|s| !s.include_title));
        assert!(samples.iter().filter(|s| s.at < at("09:13:00")).all(|s| s.include_title));
        // The 09:14:30 and 09:15:30 shots of the same block are blurred.
        let blurs: Vec<_> = h.encode_calls.borrow().iter().filter(|c| c.at > at("09:13:00")).map(|c| c.blur).collect();
        assert_eq!(blurs, [true, true]);
    });
}
