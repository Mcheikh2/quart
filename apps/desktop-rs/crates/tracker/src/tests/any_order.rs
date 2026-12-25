//! Anything at any moment, on a slow disk, a few hundred times over: whatever the order, time is
//! counted exactly while it may be, nothing goes on once the app has ended, and nothing meets the
//! tracker's state half-changed (a `RefCell` would panic).

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::future::Future;
use std::rc::Rc;
use std::time::Duration;

use quart_core::api::{
    BLOCK_MS, EntryUpsert, OwnSummary, RunningEntryResponse, ScreenshotDto, ScreenshotUploadResponse, SignedUpload, TodaySummary,
    WeekSummary, block_of,
};
use quart_core::bridge::IdleResolution;
use quart_core::errors::ClientError;
use quart_core::i18n::Locale;
use quart_core::ports::{InputKind, PowerEvent};
use quart_core::task::TaskGroup;
use quart_core::testing::{FsAnswer, run};
use quart_core::time::{MINUTE_MS, Ms, SECOND_MS, iso, parse_iso};

use super::{PROJECT, World, login, stored};

const STORIES: u64 = 12;
const STEPS: usize = 150;

#[test]
fn time_is_counted_exactly_while_it_may_be() {
    let counted: i64 = (1..=STORIES).map(|seed| run(story(seed))).sum();
    assert!(counted > 0, "the stories count nothing");
}

/// A small generator of numbers: the same seed tells the same story.
#[derive(Clone)]
struct Dice(Rc<Cell<u64>>);

impl Dice {
    fn new(seed: u64) -> Self {
        Self(Rc::new(Cell::new(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15))))
    }

    fn below(&self, n: u64) -> u64 {
        let mut x = self.0.get();
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0.set(x);
        x % n
    }

    fn pick<T: Clone>(&self, from: &[T]) -> T {
        from[usize::try_from(self.below(from.len() as u64)).unwrap()].clone()
    }

    /// Takes some turns of the engine's thread.
    fn wait(&self, at_most: u64) -> impl Future<Output = ()> + 'static {
        let turns = self.below(at_most);
        async move {
            for _ in 0..turns {
                tokio::task::yield_now().await;
            }
        }
    }
}

/// Gives the seconds counted. Every other story is hurried: the next thing happens while the last
/// one is still being written to the disk.
async fn story(seed: u64) -> i64 {
    let hurried = seed.is_multiple_of(2);
    let (w, dice) = (World::new().await, Dice::new(seed));
    answer_like_a_server(&w);
    let slow = dice.clone();
    w.fs.intercept(move |_| FsAnswer::Wait(Box::pin(slow.wait(4))));
    let asked = w.tracker.clone();
    w.time.set_settle(move || asked.settled());
    // The window asks for the view again in the middle of anything.
    let tracker = w.tracker.clone();
    let _listening = w.tracker.on_view(Rc::new(move |_| drop(tracker.view())));

    let commands = Rc::new(TaskGroup::default());
    for step in 0..STEPS {
        for _ in 0..=dice.below(3) {
            something_happens(&w, &dice, &commands);
            if hurried {
                dice.wait(12).await;
            } else {
                commands.idle().await;
                w.tracker.settled().await;
            }
        }
        w.time.advance(dice.pick(&[0, SECOND_MS, 10 * SECOND_MS, 6 * MINUTE_MS])).await;
        commands.idle().await;
        w.tracker.settled().await;

        let view = w.tracker.view();
        let awake = w.tracker.power.suspended_at.get().is_none();
        let may_count = view.signed_in && view.timer.is_running() && view.idle_prompt.is_none() && awake;
        let (counting, sensing) = (w.tracker.counting.is_on(), w.computer.hook.borrow().is_some());
        assert_eq!((counting, sensing), (may_count, may_count), "seed {seed}, step {step}: {:?}", view.timer);
    }

    drop(w.tracker.stop());
    w.tracker.shutdown(Duration::ZERO).await;
    w.tracker.settled().await;
    w.assert_over();
    let calls = || w.api.me.count() + w.api.own_summary.count() + w.api.heartbeat.count() + w.api.running.count();
    let before = calls();
    w.time.advance(20 * MINUTE_MS).await;
    assert_eq!(calls(), before, "seed {seed}");
    let blocks = blocks_sent(&w);
    // Hurried, a start and a stop can overlap by as long as the disk takes, as in the original app.
    let fits = |(counted, ran): &(i64, i64)| hurried || counted <= ran;
    assert!(blocks.iter().all(fits), "seed {seed}: more time than the entries ran: {blocks:?}");
    blocks.iter().map(|(counted, _)| counted).sum()
}

/// One thing the person, the computer or the network does.
fn something_happens(w: &World, dice: &Dice, commands: &Rc<TaskGroup>) {
    let tracker = &w.tracker;
    if tracker.power.suspended_at.get().is_some() && dice.below(2) == 0 {
        return w.power.send(PowerEvent::Resume);
    }
    match dice.below(20) {
        0 | 1 => drop(commands.start(tracker.sign_in())),
        2 => drop(commands.start(tracker.sign_out())),
        3..=5 => drop(commands.start(tracker.start_timer(PROJECT, None))),
        6 => drop(commands.start(tracker.switch_to(PROJECT, None))),
        7 => drop(commands.start(tracker.stop())),
        8 => drop(commands.start(tracker.resolve_idle(IdleResolution::Keep))),
        9 => drop(commands.start(tracker.resolve_idle(IdleResolution::DiscardContinue))),
        10 => drop(commands.start(tracker.resolve_idle(IdleResolution::DiscardStop))),
        11 => w.power.send(PowerEvent::Suspend),
        12 => drop(commands.start(tracker.delete_screenshot("s1"))),
        13 | 14 => refuse_the_next_calls(w, dice),
        15 => tracker.set_locale(dice.pick(&[Locale::Fr, Locale::En])),
        16 => {
            tracker.cancel_sign_in();
            tracker.dismiss_notice("account_busy");
        }
        _ => {
            let hook = w.computer.hook.borrow().clone();
            if let Some(hook) = hook {
                hook(InputKind::Mouse, w.time.now());
            }
        }
    }
}

/// The next entry change is refused, late, and so is the next `me`.
fn refuse_the_next_calls(w: &World, dice: &Dice) {
    let error = dice.pick(&[
        ClientError::network("offline"),
        ClientError::api(401, "unauthorized"),
        ClientError::api(403, "company_read_only"),
        ClientError::api(409, "entry_closed"),
    ]);
    let (refusal, dice) = (error.clone(), dice.clone());
    w.api.upsert_entry.once_async(move |_| {
        let (refusal, late) = (refusal.clone(), dice.wait(400));
        Box::pin(async move {
            late.await;
            Err(refusal)
        })
    });
    w.api.me.once(move |()| Err(error.clone()));
}

/// A server that keeps the entries it is sent, for a company that takes screenshots.
fn answer_like_a_server(w: &World) {
    let mut login = login();
    login.me.company.tracking.screenshots_per_10_min = 3;
    let me = login.me.clone();
    w.api.me.answer(move |()| Ok(me.clone()));
    w.api.device_code.answer(move |_| Ok(login.clone()));

    let entries = Rc::new(RefCell::new(BTreeMap::new()));
    let kept = entries.clone();
    w.api.upsert_entry.answer(move |sent| {
        let entry = stored(sent);
        kept.borrow_mut().insert(entry.id.clone(), entry.clone());
        Ok(entry)
    });
    let kept = entries.clone();
    w.api.get_entry.answer(move |id| kept.borrow().get(&id).cloned().ok_or(ClientError::api(404, "not_found")));
    w.api.running.answer(move |()| {
        let entry = entries.borrow().values().rfind(|entry| entry.ended_at.is_none()).cloned();
        Ok(RunningEntryResponse { entry })
    });

    let clock = w.time.clone();
    w.api.own_summary.answer(move |()| {
        Ok(OwnSummary {
            today: TodaySummary { work_day: "2026-11-09".into(), worked_seconds: 0, activity: None },
            week: WeekSummary { worked_seconds: 0 },
        })
    });
    w.api.list_screenshots.answer(move |_| Ok(vec![screenshot(block_of(clock.now()) - BLOCK_MS)]));
    w.api.request_screenshot_upload.answer(|_| {
        let to = SignedUpload { url: "https://files.example.test/".into(), headers: BTreeMap::new() };
        Ok(ScreenshotUploadResponse { upload: to.clone(), thumb_upload: to })
    });
    w.api.put_object.answer(|_| Ok(()));
    w.api.register_screenshot.answer(|_| Ok(screenshot(0)));
}

fn screenshot(block: Ms) -> ScreenshotDto {
    ScreenshotDto {
        id: "s1".into(),
        block_start: iso(block),
        taken_at: iso(block),
        blurred: false,
        thumb_url: String::new(),
        deletable: true,
    }
}

/// Each block sent: the seconds it counts, and those the entries ran inside it.
fn blocks_sent(w: &World) -> Vec<(i64, i64)> {
    let span = |(id, body): (String, EntryUpsert)| {
        let end = body.ended_at.as_deref().and_then(parse_iso);
        (id, (parse_iso(&body.started_at).unwrap(), end.unwrap_or(w.time.now())))
    };
    // The last change sent of each entry.
    let spans: BTreeMap<String, (Ms, Ms)> = w.api.upsert_entry.calls().into_iter().map(span).collect();
    let blocks = w.api.upload_blocks.calls().into_iter().flatten().map(|block| {
        let start = parse_iso(&block.block_start).unwrap();
        let inside = |(from, to): &(Ms, Ms)| ((*to).min(start + BLOCK_MS) - (*from).max(start)).max(0);
        (block.tracked_seconds, spans.values().map(inside).sum::<Ms>() / SECOND_MS)
    });
    blocks.collect()
}
