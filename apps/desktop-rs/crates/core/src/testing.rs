//! Fakes the other crates' tests share (feature `testing`).

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::rc::{Rc, Weak};

use async_trait::async_trait;

use crate::api::{
    BlockUpload, BlocksUploadResponse, DeviceCodeRequest, DeviceLoginResponse, EntryDto, EntryUpsert, MeResponse, OwnSummary,
    Platform, RunningEntryResponse, ScreenshotDeleteResponse, ScreenshotDto, ScreenshotRegisterRequest, ScreenshotUploadRequest,
    ScreenshotUploadResponse, SignedUpload,
};
use crate::errors::{ClientError, ClientResult};
use crate::fs::FileSystem;
use crate::ports::{PowerEvent, PowerMonitor, QuartApi};
use crate::schedule::{Guard, Job, Scheduler};
use crate::task::LocalFuture;
use crate::time::{Clock, Ms};

/// Runs a test on the engine's kind of runtime: one thread, with a `LocalSet`.
pub fn run<T>(test: impl Future<Output = T>) -> T {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("a runtime");
    tokio::task::LocalSet::new().block_on(&runtime, test)
}

/// Lets every task that can go on do so. For work that waits on nothing but other tasks.
pub async fn yield_all() {
    for _ in 0..64 {
        tokio::task::yield_now().await;
    }
}

/* ---------- time ---------- */

struct Timer {
    ms: Ms,
    job: Job,
    next: Cell<Ms>,
    on: Cell<bool>,
}

/// A clock and a scheduler the test moves: jobs run as the time advances, each one waited for, and
/// the code under test settles after each (`set_settle`).
#[derive(Clone)]
pub struct FakeTime(Rc<FakeTimeInner>);

struct FakeTimeInner {
    now: Cell<Ms>,
    timers: RefCell<Vec<Rc<Timer>>>,
    settle: RefCell<Job>,
}

impl FakeTime {
    pub fn new(start: Ms) -> Self {
        Self(Rc::new(FakeTimeInner {
            now: Cell::new(start),
            timers: RefCell::default(),
            settle: RefCell::new(Rc::new(|| Box::pin(yield_all()))),
        }))
    }

    pub fn now(&self) -> Ms {
        self.0.now.get()
    }

    /// Moves the clock without running any job.
    pub fn set(&self, now: Ms) {
        self.0.now.set(now);
    }

    /// What to wait for after each step (the tracker's `settled`).
    pub fn set_settle(&self, settle: impl Fn() -> LocalFuture + 'static) {
        self.0.settle.replace(Rc::new(settle));
    }

    pub async fn settle(&self) {
        let settle = self.0.settle.borrow().clone();
        settle().await;
    }

    fn live(&self) -> Vec<Rc<Timer>> {
        self.0.timers.borrow().iter().filter(|t| t.on.get()).cloned().collect()
    }

    /// How many jobs are scheduled.
    pub fn active(&self) -> usize {
        self.live().len()
    }

    /// Runs every job due in the next `ms`, in order, then stands `ms` later.
    pub async fn advance(&self, ms: Ms) {
        let end = self.now() + ms;
        loop {
            let live = self.live();
            let Some(next) = live.iter().map(|t| t.next.get()).min().filter(|n| *n <= end) else {
                break;
            };
            self.set(next);
            for timer in live {
                if timer.on.get() && timer.next.get() == next {
                    timer.next.set(next + timer.ms);
                    (timer.job)().await;
                }
            }
            self.settle().await;
        }
        self.set(end);
        self.settle().await;
    }

    /// Runs the jobs of every schedule of `ms` now, as a real one firing in between would.
    pub async fn fire(&self, ms: Ms) {
        for timer in self.live().into_iter().filter(|t| t.ms == ms) {
            (timer.job)().await;
        }
    }

    /// The machine sleeps: no job runs, and each schedule starts again from the wake-up.
    pub fn sleep(&self, ms: Ms) {
        self.set(self.now() + ms);
        for timer in self.0.timers.borrow().iter() {
            timer.next.set(self.now() + timer.ms);
        }
    }
}

impl Clock for FakeTime {
    fn now(&self) -> Ms {
        Self::now(self)
    }
}

impl Scheduler for FakeTime {
    fn every(&self, ms: u64, job: Job) -> Guard {
        let ms = Ms::try_from(ms).expect("a period that fits");
        let timer = Rc::new(Timer { ms, job, next: Cell::new(self.now() + ms), on: Cell::new(true) });
        self.0.timers.borrow_mut().push(timer.clone());
        Guard::new(move || timer.on.set(false))
    }
}

/* ---------- files ---------- */

/// A file operation about to happen.
#[derive(Debug, Clone, Copy)]
pub enum FsCall<'a> {
    Read(&'a Path),
    Write { path: &'a Path, bytes: &'a [u8], flush: bool },
    Rename { from: &'a Path, to: &'a Path },
    Remove(&'a Path),
    List(&'a Path),
}

/// What a test makes of it.
pub enum FsAnswer {
    Go,
    Fail(io::Error),
    /// Goes on once the future is done.
    Wait(LocalFuture),
}

type Intercept = Rc<dyn Fn(FsCall<'_>) -> FsAnswer>;

/// A disk in memory. `intercept` makes operations fail or wait.
#[derive(Default)]
pub struct MemFs {
    files: RefCell<BTreeMap<PathBuf, Vec<u8>>>,
    intercept: RefCell<Option<Intercept>>,
}

impl MemFs {
    pub fn new() -> Rc<Self> {
        Rc::default()
    }

    pub fn intercept(&self, with: impl Fn(FsCall<'_>) -> FsAnswer + 'static) {
        self.intercept.replace(Some(Rc::new(with)));
    }

    pub fn stop_intercepting(&self) {
        self.intercept.replace(None);
    }

    pub fn put(&self, path: impl Into<PathBuf>, bytes: impl Into<Vec<u8>>) {
        self.files.borrow_mut().insert(path.into(), bytes.into());
    }

    pub fn get(&self, path: impl AsRef<Path>) -> Option<Vec<u8>> {
        self.files.borrow().get(path.as_ref()).cloned()
    }

    pub fn text(&self, path: impl AsRef<Path>) -> Option<String> {
        self.get(path).map(|b| String::from_utf8(b).expect("text"))
    }

    pub fn delete(&self, path: impl AsRef<Path>) {
        self.files.borrow_mut().remove(path.as_ref());
    }

    /// The names in a folder, sorted.
    pub fn names(&self, dir: impl AsRef<Path>) -> Vec<String> {
        let dir = dir.as_ref();
        let name = |p: &PathBuf| p.file_name().map(|n| n.to_string_lossy().into_owned());
        self.files.borrow().keys().filter(|p| p.parent() == Some(dir)).filter_map(name).collect()
    }

    async fn ask(&self, call: FsCall<'_>) -> io::Result<()> {
        let intercept = self.intercept.borrow().clone();
        match intercept.map_or(FsAnswer::Go, |i| i(call)) {
            FsAnswer::Go => Ok(()),
            FsAnswer::Fail(e) => Err(e),
            FsAnswer::Wait(until) => {
                until.await;
                Ok(())
            }
        }
    }
}

fn missing() -> io::Error {
    io::ErrorKind::NotFound.into()
}

#[async_trait(?Send)]
impl FileSystem for MemFs {
    async fn create_dir_all(&self, _dir: &Path) -> io::Result<()> {
        Ok(())
    }

    async fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        self.ask(FsCall::Read(path)).await?;
        self.get(path).ok_or_else(missing)
    }

    async fn write(&self, path: &Path, bytes: &[u8], flush: bool) -> io::Result<()> {
        self.ask(FsCall::Write { path, bytes, flush }).await?;
        self.put(path, bytes);
        Ok(())
    }

    async fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        self.ask(FsCall::Rename { from, to }).await?;
        let bytes = self.files.borrow_mut().remove(from).ok_or_else(missing)?;
        self.put(to, bytes);
        Ok(())
    }

    async fn remove(&self, path: &Path) -> io::Result<()> {
        self.ask(FsCall::Remove(path)).await?;
        self.delete(path);
        Ok(())
    }

    async fn list(&self, dir: &Path) -> io::Result<Vec<String>> {
        self.ask(FsCall::List(dir)).await?;
        let names = self.names(dir);
        if names.is_empty() { Err(missing()) } else { Ok(names) }
    }
}

/* ---------- power ---------- */

type Listener = Rc<dyn Fn(PowerEvent)>;
type HeardWhileAlive = Weak<dyn Fn(PowerEvent)>;

/// The computer's sleep and lock events, sent by the test.
#[derive(Clone, Default)]
pub struct FakePower {
    listeners: Rc<RefCell<Vec<HeardWhileAlive>>>,
}

impl FakePower {
    pub fn send(&self, event: PowerEvent) {
        let listeners: Vec<Listener> = self.listeners.borrow().iter().filter_map(Weak::upgrade).collect();
        for listener in listeners {
            listener(event);
        }
    }

    pub fn listeners(&self) -> usize {
        self.listeners.borrow().iter().filter(|l| l.strong_count() > 0).count()
    }
}

impl PowerMonitor for FakePower {
    fn listen(&self, listener: Listener) -> Guard {
        self.listeners.borrow_mut().push(Rc::downgrade(&listener));
        Guard::new(move || drop(listener))
    }
}

/* ---------- scripted functions ---------- */

type Answer<A, R> = Rc<dyn Fn(A) -> LocalFuture<R>>;

/// A function the test scripts and looks at (vitest's `vi.fn`): it notes each call's arguments,
/// then gives the next `once` answer, else the standing one.
pub struct Mock<A, R> {
    calls: RefCell<Vec<A>>,
    once: RefCell<VecDeque<Answer<A, R>>>,
    answer: RefCell<Answer<A, R>>,
}

impl<A: Clone + 'static, R: 'static> Mock<A, R> {
    pub fn new(answer: impl Fn(A) -> R + 'static) -> Self {
        Self { calls: RefCell::default(), once: RefCell::default(), answer: RefCell::new(Self::ready(answer)) }
    }

    fn ready(answer: impl Fn(A) -> R + 'static) -> Answer<A, R> {
        Rc::new(move |args| Box::pin(std::future::ready(answer(args))))
    }

    /// The answer from now on.
    pub fn answer(&self, with: impl Fn(A) -> R + 'static) {
        self.answer.replace(Self::ready(with));
    }

    /// The same, for an answer that takes time.
    pub fn answer_async(&self, with: impl Fn(A) -> LocalFuture<R> + 'static) {
        self.answer.replace(Rc::new(with));
    }

    /// The answer to one call: the first one not yet given to another `once`.
    pub fn once(&self, with: impl Fn(A) -> R + 'static) {
        self.once.borrow_mut().push_back(Self::ready(with));
    }

    pub fn once_async(&self, with: impl Fn(A) -> LocalFuture<R> + 'static) {
        self.once.borrow_mut().push_back(Rc::new(with));
    }

    pub fn calls(&self) -> Vec<A> {
        self.calls.borrow().clone()
    }

    pub fn count(&self) -> usize {
        self.calls.borrow().len()
    }

    /// Forgets the calls so far; the answers stay.
    pub fn clear(&self) {
        self.calls.borrow_mut().clear();
    }

    pub fn call(&self, args: A) -> LocalFuture<R> {
        self.calls.borrow_mut().push(args.clone());
        let once = self.once.borrow_mut().pop_front();
        let answer = once.unwrap_or_else(|| self.answer.borrow().clone());
        answer(args)
    }
}

/// Holds answers back until the test opens it: `mock.once_async(gate.then(|_| Ok(())))`.
#[derive(Clone, Default)]
pub struct Gate(Rc<GateInner>);

#[derive(Default)]
struct GateInner {
    open: Cell<bool>,
    opened: tokio::sync::Notify,
}

impl Gate {
    pub fn open(&self) {
        self.0.open.set(true);
        self.0.opened.notify_waiters();
    }

    pub async fn passed(&self) {
        while !self.0.open.get() {
            self.0.opened.notified().await;
        }
    }

    pub fn then<A: 'static, R: 'static>(&self, answer: impl Fn(A) -> R + 'static) -> impl Fn(A) -> LocalFuture<R> + 'static {
        let gate = self.clone();
        let answer = Rc::new(answer);
        move |args| {
            let (gate, answer) = (gate.clone(), answer.clone());
            Box::pin(async move {
                gate.passed().await;
                answer(args)
            })
        }
    }
}

/* ---------- the server ---------- */

type Api<A, R> = Mock<A, ClientResult<R>>;

/// The device API as one [`Mock`] per call. Each answers "offline" until the test says otherwise.
pub struct FakeApi {
    pub ping: Api<(), ()>,
    pub device_code: Api<DeviceCodeRequest, DeviceLoginResponse>,
    pub me: Api<(), MeResponse>,
    pub own_summary: Api<(), OwnSummary>,
    pub upsert_entry: Api<(String, EntryUpsert), EntryDto>,
    pub get_entry: Api<String, EntryDto>,
    pub running: Api<(), RunningEntryResponse>,
    pub upload_blocks: Api<Vec<BlockUpload>, BlocksUploadResponse>,
    pub heartbeat: Api<Platform, ()>,
    pub request_screenshot_upload: Api<ScreenshotUploadRequest, ScreenshotUploadResponse>,
    pub put_object: Api<(SignedUpload, Vec<u8>), ()>,
    pub register_screenshot: Api<ScreenshotRegisterRequest, ScreenshotDto>,
    pub list_screenshots: Api<String, Vec<ScreenshotDto>>,
    pub delete_screenshot: Api<String, ScreenshotDeleteResponse>,
}

impl Default for FakeApi {
    fn default() -> Self {
        fn offline<A: Clone + 'static, R: 'static>() -> Api<A, R> {
            Mock::new(|_| Err(ClientError::network("offline")))
        }
        Self {
            ping: offline(),
            device_code: offline(),
            me: offline(),
            own_summary: offline(),
            upsert_entry: offline(),
            get_entry: offline(),
            running: offline(),
            upload_blocks: offline(),
            heartbeat: offline(),
            request_screenshot_upload: offline(),
            put_object: offline(),
            register_screenshot: offline(),
            list_screenshots: offline(),
            delete_screenshot: offline(),
        }
    }
}

#[async_trait(?Send)]
impl QuartApi for FakeApi {
    async fn ping(&self) -> ClientResult<()> {
        self.ping.call(()).await
    }
    async fn device_code(&self, request: &DeviceCodeRequest) -> ClientResult<DeviceLoginResponse> {
        self.device_code.call(request.clone()).await
    }
    async fn me(&self) -> ClientResult<MeResponse> {
        self.me.call(()).await
    }
    async fn own_summary(&self) -> ClientResult<OwnSummary> {
        self.own_summary.call(()).await
    }
    async fn upsert_entry(&self, id: &str, body: &EntryUpsert) -> ClientResult<EntryDto> {
        self.upsert_entry.call((id.to_owned(), body.clone())).await
    }
    async fn get_entry(&self, id: &str) -> ClientResult<EntryDto> {
        self.get_entry.call(id.to_owned()).await
    }
    async fn running(&self) -> ClientResult<RunningEntryResponse> {
        self.running.call(()).await
    }
    async fn upload_blocks(&self, blocks: &[BlockUpload]) -> ClientResult<BlocksUploadResponse> {
        self.upload_blocks.call(blocks.to_vec()).await
    }
    async fn heartbeat(&self, platform: Platform) -> ClientResult<()> {
        self.heartbeat.call(platform).await
    }
    async fn request_screenshot_upload(&self, request: &ScreenshotUploadRequest) -> ClientResult<ScreenshotUploadResponse> {
        self.request_screenshot_upload.call(request.clone()).await
    }
    async fn put_object(&self, to: &SignedUpload, bytes: Vec<u8>) -> ClientResult<()> {
        self.put_object.call((to.clone(), bytes)).await
    }
    async fn register_screenshot(&self, request: &ScreenshotRegisterRequest) -> ClientResult<ScreenshotDto> {
        self.register_screenshot.call(request.clone()).await
    }
    async fn list_screenshots(&self, day: &str) -> ClientResult<Vec<ScreenshotDto>> {
        self.list_screenshots.call(day.to_owned()).await
    }
    async fn delete_screenshot(&self, id: &str) -> ClientResult<ScreenshotDeleteResponse> {
        self.delete_screenshot.call(id.to_owned()).await
    }
}
