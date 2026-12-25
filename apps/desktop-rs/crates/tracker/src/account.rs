//! Who is signed in: one sign-in or sign-out at a time, and what each does to the session.
//!
//! What happens when they meet half-way, as in the TypeScript app:
//! - a second sign-in, or a second sign-out, joins the one running;
//! - a sign-out asked for during a sign-in runs after it, and the reverse;
//! - a start or a switch already being written goes first; one asked for meanwhile is refused with
//!   a notice;
//! - `shutdown` waits for neither. During a sign-out the timer has already stopped; it drains the
//!   same queue for its own time at most, then forgets the device key itself, so the person is
//!   signed out at the next launch (the TypeScript app comes back signed in). During a sign-in
//!   nothing is tracked yet, so it ends at once, and the next launch goes on with the person whose
//!   key was saved, if it was;
//! - after `dispose` a sign-in or sign-out goes on to its end, but starts no loop, counts nothing
//!   and shows nothing.
//!
//! New with the browser: a sign-out, a shutdown and a dispose first give up a sign-in that still
//! waits for it, which could take ten minutes.

use std::cell::{Cell, RefCell};
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;

use futures_util::FutureExt;
use futures_util::future::Shared;
use quart_core::api::DeviceLoginResponse;
use quart_core::bridge::{BridgeErrorCode, BridgeResult};
use quart_core::ids::same_id;
use quart_core::ports::PortError;
use quart_core::server_url::parse_server_url;
use quart_core::task::{LocalFuture, start};
use quart_tracking::TimerError;

use crate::Tracker;
use crate::notices::Notice;
use crate::under_way::UnderWay;

const SIGN_OUT_DRAIN_MS: u64 = 5_000;

#[derive(Default)]
pub(crate) struct Account {
    pub signed_in: Cell<bool>,
    /// The session epoch: it moves on at every sign-out and sign-in. Every request path takes it
    /// before it awaits and drops the answer, or the error (a 401 included), once it has moved: a
    /// late answer for the previous person (or the previous key) never acts on the next session.
    pub epoch: Cell<u64>,
    /// The company can't track: starts are refused.
    pub read_only: Cell<bool>,
    /// The sign-in or sign-out running now, or the last one waiting for its turn.
    op: RefCell<Option<AccountOp>>,
    op_count: Cell<u64>,
    /// Sign-outs running or waiting for their turn.
    pub sign_outs: UnderWay,
    /// Moves on when the sign-ins asked for so far are given up; see `sign_in`.
    pub attempt: Cell<u64>,
    /// The sign-in page is open in the browser and the app waits for it.
    pub browser_open: Cell<bool>,
}

/// Several callers may wait for the same sign-out, so its error is shared.
pub(crate) type SignOutResult = Result<(), Arc<TimerError>>;

#[derive(Clone)]
struct AccountOp {
    id: u64,
    run: AccountRun,
}

#[derive(Clone)]
enum AccountRun {
    SignIn(Shared<LocalFuture<BridgeResult>>),
    SignOut(Shared<LocalFuture<SignOutResult>>),
}

impl AccountRun {
    /// Over, however it went.
    async fn ended(self) {
        match self {
            Self::SignIn(run) => drop(run.await),
            Self::SignOut(run) => drop(run.await),
        }
    }
}

impl Tracker {
    /* ---------- one at a time ---------- */

    /// A sign-in or a sign-out runs, or waits for its turn.
    pub(crate) fn account_busy(&self) -> bool {
        self.account.op.borrow().is_some()
    }

    pub(crate) fn queue_sign_in(self: &Rc<Self>) -> LocalFuture<BridgeResult> {
        if let Some(AccountRun::SignIn(running)) = self.last_account_run() {
            return Box::pin(running);
        }
        let work = self.clone().do_sign_in(self.account.attempt.get());
        self.queue_account_run(work, AccountRun::SignIn)
    }

    pub(crate) fn queue_sign_out(
        self: &Rc<Self>,
        work: impl Future<Output = SignOutResult> + 'static,
    ) -> LocalFuture<SignOutResult> {
        if let Some(AccountRun::SignOut(running)) = self.last_account_run() {
            return Box::pin(running);
        }
        let leaving = self.account.sign_outs.begin();
        let work = async move {
            let result = work.await;
            drop(leaving);
            result
        };
        self.queue_account_run(work, AccountRun::SignOut)
    }

    fn last_account_run(&self) -> Option<AccountRun> {
        self.account.op.borrow().as_ref().map(|op| op.run.clone())
    }

    /// `work` begins once the sign-in or sign-out before it is over, and so are the starts and
    /// switches being written.
    fn queue_account_run<T: Clone + 'static>(
        self: &Rc<Self>,
        work: impl Future<Output = T> + 'static,
        kind: impl FnOnce(Shared<LocalFuture<T>>) -> AccountRun,
    ) -> LocalFuture<T> {
        let before = self.last_account_run();
        let id = self.account.op_count.get() + 1;
        self.account.op_count.set(id);
        let this = self.clone();
        let done = start(async move {
            if let Some(run) = before {
                run.ended().await;
            }
            this.timer_ops.idle().await;
            let result = work.await;
            this.forget_account_op(id);
            result
        })
        .shared();
        self.account.op.replace(Some(AccountOp { id, run: kind(done.clone()) }));
        Box::pin(done)
    }

    fn forget_account_op(&self, id: u64) {
        let mut op = self.account.op.borrow_mut();
        if op.as_ref().is_some_and(|op| op.id == id) {
            *op = None;
        }
    }

    /* ---------- a new session ---------- */

    /// The browser's sign-in gave a device key: the person's session begins. Nothing is kept of it
    /// when it fails half-way.
    pub(crate) async fn begin_session(self: &Rc<Self>, login: DeviceLoginResponse) -> BridgeResult {
        // Answers to anything asked before this point are ignored from now on.
        self.next_epoch();
        let Err(e) = self.open_account(login).await else {
            return Ok(());
        };
        self.log(&format!("Sign-in failed: {e}"));
        if !self.account.signed_in.get() {
            self.forget_device_key().await;
        }
        Err(self.failure("auth.generic", BridgeErrorCode::Generic))
    }

    fn next_epoch(&self) {
        self.account.epoch.set(self.account.epoch.get() + 1);
    }

    async fn open_account(self: &Rc<Self>, login: DeviceLoginResponse) -> Result<(), PortError> {
        // Writes still in flight must land before the outbox may be moved aside. Not `settled()`:
        // a server sign-out queued behind this sign-in is one of the background tasks.
        self.quiesce().await;
        let user_id = login.me.user.id.clone();
        // The outbox belongs to the person who queued it: another person starts with a fresh one.
        let previous = self.cache.borrow().user_id.clone();
        match previous {
            Some(previous) if !same_id(&previous, &user_id) => self.switch_person(Some(&previous)).await?,
            None if self.queued() > 0 => self.switch_person(None).await?,
            _ => {}
        }
        // An earlier key goes first (its file may have been held at their sign-out), then this person
        // is written down, then their key, and nobody is signed in otherwise. Were the app cut short
        // in between, no launch finds one person's key under another one's name: what the one does
        // from then on would be sent as the other's.
        self.deps.tokens.clear().await?;
        self.own_queue(&user_id);
        self.save_cache(|cache| cache.set_person(&login.me)).await?;
        self.deps.tokens.save(&login.token).await?;
        let me = match self.net.me().await {
            Ok(me) => me,
            Err(e) => {
                if !e.is_network() {
                    self.log(&format!("Could not refresh the account after sign-in: {e}"));
                }
                login.me
            }
        };
        self.update_cache(|cache| cache.set_person(&me));
        // The outbox is this person's (on the disk too), so their set-aside queue may join it.
        self.restore_set_aside(&user_id).await?;
        let session = self.session().ok_or("the session is closed")?;
        session.timer.load().await?;
        self.account.signed_in.set(true);
        self.account.read_only.set(false);
        self.remove_notices(&[Notice::SignedOut]);
        self.apply_me(&me);
        if let Err(e) = session.timer.reconcile().await {
            self.log(&format!("Reconcile failed: {e}"));
        }
        session.engine.resume();
        session.engine.wake();
        self.start_loops();
        self.apply_state(self.now());
        if me.company.status.is_frozen() {
            self.bg_try(self.clone().on_read_only());
        }
        self.bg(self.pump_sync());
        self.bg(self.clone().refresh_summary());
        self.emit_view();
        Ok(())
    }

    /// What is queued from now on is this person's.
    pub(crate) fn own_queue(&self, user_id: &str) {
        if let Some(session) = self.session() {
            session.outbox.set_owner(user_id);
        }
    }

    /// Waits for the writes in flight (block flushes, the pump, the session cache), not for every
    /// background task.
    async fn quiesce(&self) {
        let settled = self.blocks.settling.run(async {});
        let pumped = self.sync.running();
        let saved = self.cache_writes.run(async {});
        settled.await;
        if let Some(pump) = pumped {
            pump.await;
        }
        saved.await;
    }

    /* ---------- the end of a session ---------- */

    /// Signed out: stop the timer (queued), keep the queue, stop every loop, forget the device key.
    pub(crate) async fn end_session(self: &Rc<Self>, drain: bool) -> SignOutResult {
        // Answers to the session's requests still in flight (me, the summary, a heartbeat) are ignored.
        self.next_epoch();
        self.stop_timer().await.map_err(Arc::new)?;
        self.settle_blocks(true).await;
        if drain {
            self.drain(SIGN_OUT_DRAIN_MS).await;
        }
        self.account.signed_in.set(false);
        self.account.read_only.set(false);
        self.stop_loops();
        self.apply_state(self.now());
        self.forget_device_key().await;
        self.totals.forget();
        self.shots.forget_server_list();
        self.reach.last_sync_at.set(None);
        self.remove_notices(&[
            Notice::CompanyReadOnly,
            Notice::CompanySuspended,
            Notice::OtherDevice,
            Notice::StopRejected,
            Notice::CaptureFailed,
        ]);
        self.emit_view();
        Ok(())
    }

    /// Holds even when the file of the key can't be deleted: the session file says so too.
    pub(crate) async fn forget_device_key(self: &Rc<Self>) {
        self.update_cache(|cache| cache.signed_out = true);
        self.delete_device_key().await;
    }

    pub(crate) async fn delete_device_key(&self) {
        if let Err(e) = self.deps.tokens.clear().await {
            self.log(&format!("Could not delete the device token: {e}"));
        }
    }

    /// The server closed the session `epoch` (a 401). Never the next one: a late 401 is for the old key.
    pub(crate) async fn on_signed_out_by_server(self: Rc<Self>, epoch: u64) -> SignOutResult {
        if !self.account.signed_in.get() || epoch != self.account.epoch.get() {
            return Ok(());
        }
        self.add_notice(Notice::SignedOut);
        let this = self.clone();
        self.queue_sign_out(async move {
            // A sign-out or sign-in in between already ended that session.
            if this.account.signed_in.get() && epoch == this.account.epoch.get() { this.end_session(false).await } else { Ok(()) }
        })
        .await
    }

    /* ---------- the server's address ---------- */

    /// Only while signed out: the session, the queue and the key all belong to one server. Saved in
    /// config.json next to the outbox.
    pub(crate) async fn change_server(self: Rc<Self>, url: Option<String>) -> BridgeResult {
        if !self.deps.custom_server {
            return Err(self.failure("auth.generic", BridgeErrorCode::Generic));
        }
        if self.account.signed_in.get() || self.account_busy() {
            return Err(self.failure("desktop.error.serverWhileSignedIn", BridgeErrorCode::SignedIn));
        }
        let next = url.as_deref().map(parse_server_url);
        if next == Some(None) {
            return Err(self.failure("desktop.error.serverUrl", BridgeErrorCode::InvalidUrl));
        }
        let (next, server) = (next.flatten(), &self.deps.server);
        // Changes still queued belong to this server: another one would take (and acknowledge) them.
        let changes = next.as_deref().unwrap_or(server.default_url()) != server.url();
        if changes && self.queued() > 0 {
            return Err(self.failure("desktop.error.serverChangesWaiting", BridgeErrorCode::ChangesWaiting));
        }
        server.set(next);
        if let Err(e) = self.save_config().await {
            self.log(&format!("Could not save the server address: {e}"));
        }
        self.emit_view();
        Ok(())
    }
}
