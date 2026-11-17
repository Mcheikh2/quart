import * as nodeFs from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  BLOCK_SECONDS,
  MAX_BLOCKS_PER_UPLOAD,
  MAX_THUMB_BYTES,
  t,
  type BlockUpload,
  type EntryDto,
  type Locale,
  type MeResponse,
  type MessageKey,
  type OwnSummary,
  type Platform,
  type ScreenshotDeleteResponse,
  type ScreenshotDto,
  type TrackingSettings,
} from '@quart/shared'
import type { QuartClient } from './api/client'
import { QuartApiError, QuartNetworkError } from './api/errors'
import { describe, signInWithClerk, type ClerkSignInFailure } from './auth/clerk-sign-in'
import type { ClerkTokenSource } from './auth/clerk-token-source'
import type { ScreenCapturer } from './capture/capture'
import { macSettingsUrl, missingMacPermissions, type MacPermissionKind, type MacPermissions } from './os/mac-permissions'
import { layoutComposite, type CompositeLayout } from './capture/composite'
import type { EncodedShot } from './capture/encode'
import { planShots } from './capture/schedule'
import type { ActiveWindowSampler } from './os/active-window'
import type { InputHook, InputKind } from './os/input-hook'
import {
  Outbox,
  outboxFileText,
  readOutboxFile,
  removeWithRetry,
  renameWithRetry,
  type NewOutboxOp,
  type OutboxFs,
  type OutboxOp,
} from './sync/outbox'
import { SyncEngine, type SyncClient, type SyncEvent, type TickResult } from './sync/sync-engine'
import { ActivityAccumulator } from './tracking/activity'
import { IdleDetector, type IdleResolution } from './tracking/idle'
import { createFileTimerStore, TimerService, type OtherDevice, type TimerState } from './tracking/timer'
import type { Clock } from './util/clock'
import { ServerSetting } from './config/server-setting'
import type { AppNotice, AppView, BridgeErrorCode, BridgeHandlers, BridgeResult, NoticeKind } from '../shared/bridge'
import { parseServerUrl } from '../shared/server-url'

/** Every client call the tracker and the services it drives make; a `QuartClient` fits. */
export type TrackerClient = SyncClient &
  Pick<QuartClient, 'deviceExchange' | 'me' | 'ownSummary' | 'listScreenshots' | 'deleteScreenshot' | 'heartbeat'>

export type PowerEvent = 'suspend' | 'resume' | 'lock-screen' | 'unlock-screen'

/** The slice of Electron's `powerMonitor` the tracker listens to. */
export interface PowerMonitorLike {
  on(event: PowerEvent, listener: () => void): unknown
  removeListener?(event: PowerEvent, listener: () => void): unknown
}

/** Where the device token lives (`TokenStore`). */
export interface TokenHolder {
  load(): Promise<string | null>
  save(token: string): Promise<void>
  clear(): Promise<void>
  /** False when the OS can't encrypt the token (it is kept in memory only). Default true. */
  readonly persistent?: boolean
}

/** A fetched image: what the server said it is, and its bytes. */
export interface FetchedImage {
  contentType: string
  bytes: Uint8Array
}

export type EncodeShot = (
  images: Map<string, Buffer>,
  opts: { blur: boolean; layout: CompositeLayout },
) => Promise<EncodedShot>

/** The file operations the tracker uses: the outbox's, and listing a folder. */
export type TrackerFs = OutboxFs & Pick<typeof nodeFs, 'readdir'>

export interface TrackerDeps {
  /** `userData`: holds outbox.json, timer.json, session.json and pending-shots/. */
  dataDir: string
  fs?: TrackerFs
  clock: Clock
  /** Calls `fn` every `ms` until the returned function is called. */
  scheduleEvery: (ms: number, fn: () => unknown) => () => void
  /** 0 <= r < 1, for the screenshot moments. */
  rand: () => number
  newId: () => string
  powerMonitor: PowerMonitorLike
  client: TrackerClient
  tokens: TokenHolder
  /** The Clerk sign-in that gives a token for `device-exchange` (6b's sign-in window; a fake in development). */
  tokenSource: ClerkTokenSource
  inputHook: InputHook
  sampler: ActiveWindowSampler
  capturer: ScreenCapturer
  encode: EncodeShot
  platform: Platform
  deviceName: string
  /** The language before anyone signs in. */
  systemLocale: Locale
  /** Reads the macOS permissions; leave out where they don't exist (Windows). */
  checkMacPermissions?: () => MacPermissions
  /** Opens a URL in the system: the System Settings panes (permission notice) and the web dashboard. */
  openExternal?: (url: string) => Promise<unknown> | unknown
  /** The server address the API client reads; the tracker loads and saves a custom one. */
  server?: ServerSetting
  /**
   * Whether the server address may be changed ("Avancé"): development builds only (spec §4.2). A
   * packaged build has one fixed server, since each server needs its own Clerk instance, and
   * ignores an address saved by a development build. Default false.
   */
  customServer?: boolean
  /** The seller's contact address (build-time `QUART_SELLER_CONTACT`). */
  sellerContact?: string
  /** Downloads a screenshot thumbnail from its signed link (main process only, never the renderer). */
  fetchImage?: (url: string) => Promise<FetchedImage>
  log?: (message: string, error?: unknown) => void
}

/** Used when the build sets none (Plan 3 adds the address to `/me`). */
export const DEFAULT_SELLER_CONTACT = 'contact@quart.app'
const DEFAULT_SERVER_URL = 'http://localhost:3000'

const BLOCK_MS = BLOCK_SECONDS * 1000
const SECOND_MS = 1000
const TICK_MS = 1000
const SAMPLE_MS = 5000
const SYNC_MS = 5000
const MINUTE_MS = 60_000
const SETTINGS_MS = 10 * 60_000
/** A pump settles at most this many ops per wake (loop `tick()` while it makes progress, bounded). */
const MAX_OPS_PER_PUMP = 50
/** A tick this late means the machine slept (or the process froze) without a power event. */
const CLOCK_JUMP_MS = 60_000
const MAX_SHOT_WIDTH = 1920
const SIGN_OUT_DRAIN_MS = 5000
/** How long a sign-out waits at most for Clerk's session to end (it never holds the device key's). */
const CLERK_SIGN_OUT_MS = 3000
const SHUTDOWN_DRAIN_MS = 3000

const OUTBOX_FILE = 'outbox.json'
const TIMER_FILE = 'timer.json'
const SESSION_FILE = 'session.json'
/** The app's settings: the server address. */
const CONFIG_FILE = 'config.json'
const SHOTS_DIR = 'pending-shots'
const THUMB_TYPES = new Set(['image/webp', 'image/png', 'image/jpeg'])
/** Display counts kept for this device's latest screenshots. */
const MAX_REMEMBERED_SHOTS = 50

/** Until the company's settings are known nothing is captured and titles are never read. */
const SAFE_TRACKING: TrackingSettings = {
  screenshotsPer10Min: 0,
  blurScreenshots: true,
  idleMinutes: 5,
  trackWindowTitles: false,
  trackFullUrls: false,
}

type Running = Extract<TimerState, { status: 'running' }>
type ShotOp = Extract<NewOutboxOp, { kind: 'screenshot' }>

/** Tracked time of one entry, mirrored on the accumulator's intervals (ms). */
interface Segment {
  entryId: string
  from: number
  to: number | null
}

/**
 * The idle prompt. Counting stopped at `idleSince`; `awake` are the spans since then while the
 * machine was awake, which "keep" counts again (a sleep in between never is).
 */
interface Prompt {
  idleSince: number
  entryId: string
  awake: Array<{ from: number; to: number | null }>
}

/** A screenshot written to pending-shots/ but not queued yet: it waits until no idle decision can still discard it. */
interface HeldShot {
  takenAt: number
  block: number
  /** null while the capture is still being encoded. */
  op: ShotOp | null
  dropped: boolean
}

interface Session {
  outbox: Outbox
  timer: TimerService
  engine: SyncEngine
  off: () => void
}

interface StoredNotice {
  id: string
  kind: NoticeKind
  count: number
  /** `other_device`: whether this device's timer stopped because of it, or nothing ran here. */
  otherDevice?: OtherDevice
}

/** What survives a restart besides the token, the outbox and the timer state. */
interface SessionCache {
  /** The last person signed in on this device. Kept after sign-out: the outbox is theirs. */
  userId: string | null
  /** Their last `me` (works offline); hidden from the view while signed out. */
  me: MeResponse | null
  /** The language chosen in the app (FR | EN); overrides the account's, for `localeFor` only. */
  locale: Locale | null
  /**
   * Who chose `locale`: a person (signed in), or null when it was chosen on the sign-in screen,
   * which is for the sign-in that follows (it then becomes that person's). Another person's
   * sign-in never inherits it.
   */
  localeFor: string | null
  /** While the timer runs, the last moment the tracker was known to be alive (a crash leaves it). */
  lastAliveAt: string | null
  /** The project and task this person's timer ran on last (the tray's "Start: …"). */
  lastSelection: { projectId: string; taskId: string | null } | null
  /** When this device's timer last stopped, and whether a company status change stopped it. */
  lastStop: { at: string; byStatus: boolean } | null
}

const EMPTY_CACHE: SessionCache = {
  userId: null,
  me: null,
  locale: null,
  localeFor: null,
  lastAliveAt: null,
  lastSelection: null,
  lastStop: null,
}

const blockOf = (ms: number) => ms - (((ms % BLOCK_MS) + BLOCK_MS) % BLOCK_MS)
const iso = (ms: number) => new Date(ms).toISOString()
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
const isReadOnly = (me: MeResponse) => me.company.status === 'read_only' || me.company.status === 'suspended'
/** The notice of a company that can't track: suspended by the seller, or read-only. */
const companyNotice = (me: MeResponse | null): NoticeKind =>
  me?.company.status === 'suspended' ? 'company_suspended' : 'company_read_only'
/** States, not messages: they go away when the state does, never by a click. */
const STATE_NOTICES: readonly NoticeKind[] = ['company_read_only', 'company_suspended', 'mac_permissions']

/**
 * The desktop tracker: drives the timer, the activity accumulator, idle detection, screenshots,
 * the outbox and its sync, heartbeats and settings, and builds the view the window shows.
 *
 * Tracking only while the timer runs: the input hook, window sampling and screen capture are
 * on only while signed in, the timer runs, the machine is awake and no idle prompt is open.
 *
 * Time model:
 * - "Counting": the accumulator's tracked interval is open (`segments` label it with the entry).
 * - Idle: once nobody touched the keyboard or mouse for `idleMinutes`, counting stops back at
 *   the last input and the prompt opens. Keep counts the span again, as idle; discard stops the
 *   entry at `idleSince` (and may start a new one). Only the person keeps: a prompt ended any
 *   other way (Stop, start/switch, quit, sign-out, 401, read-only) is a discard, and one whose
 *   timer ended elsewhere closes as discarded. The same timer under a new id keeps it open.
 * - A block (10 minutes) is complete-flushed only once no idle decision, pending or still
 *   possible, can change it; a screenshot is queued under the same rule. A stop, a suspend and
 *   shutdown also queue a snapshot of the open block (safe: the last upload of a slot wins).
 * - Sleep: counting stops at the suspend; on resume after more than `idleMinutes` the prompt
 *   opens with `idleSince` = the sleep start. The sleep itself is never counted.
 */
export class Tracker {
  private readonly fs: TrackerFs
  private readonly net: TrackerClient
  private readonly log: (message: string, error?: unknown) => void
  private cache: SessionCache = { ...EMPTY_CACHE }
  private cacheWrite: Promise<void> = Promise.resolve()
  private session: Session | null = null
  private signedIn = false
  /**
   * The session epoch: it moves on at every sign-out and sign-in. Every request path takes it
   * before it awaits and drops the answer, or the error (a 401 included), once it has moved: a
   * late answer for the previous person (or the previous token) never acts on the next session.
   */
  private epoch = 0
  private readOnly = false
  private online = true
  /** The company's settings as last fetched. */
  private latest: TrackingSettings = SAFE_TRACKING
  /** The settings of the current block (the latest ones apply from the next block). */
  private active: TrackingSettings = SAFE_TRACKING
  private activeBlock: number | null = null
  private acc = new ActivityAccumulator({ blockSeconds: BLOCK_SECONDS })
  private readonly idle = new IdleDetector({ idleMinutes: SAFE_TRACKING.idleMinutes })
  private segments: Segment[] = []
  private counting: string | null = null
  private sensing = false
  /** The last input forwarded (or the last idle reset): any later idle span starts here. */
  private quietSince = 0
  private prompt: Prompt | null = null
  private suspendedAt: number | null = null
  private locked = false
  private shots: { block: number; times: number[]; taken: number } | null = null
  private capturing = false
  private held: HeldShot[] = []
  /** Slots whose screenshot the person deleted: their time is gone, their block is never sent. */
  private readonly deletedSlots = new Set<number>()
  /** The last queued version of each open block, so an identical one isn't queued twice. */
  private readonly lastSent = new Map<string, string>()
  /** Epoch seconds with input, over the last 10 minutes. */
  private readonly recentInput = new Set<number>()
  private lastSampleAt = 0
  private sampling = false
  private lastTickAt: number | null = null
  private ticking = false
  private loops: Array<() => void> = []
  private sampleLoop: (() => void) | null = null
  private notices: StoredNotice[] = []
  /** The macOS permissions found missing at the last check (screen first). */
  private macMissing: MacPermissionKind[] = []
  private captureNoticeMuted = false
  private summary: { data: OwnSummary; at: number } | null = null
  /**
   * The spans this device's timer ran without a break (a switch or an adopted entry is no
   * break), the last one open while it runs. Live time is their part after the summary's
   * instant, so the totals never drop between a switch or a stop and the next summary.
   */
  private runs: Array<{ since: number; until: number | null }> = []
  private screenshots: ScreenshotDto[] = []
  private readonly viewListeners = new Set<(v: AppView) => void>()
  private viewQueued = false
  private readonly tasks = new Set<Promise<unknown>>()
  private settleChain: Promise<void> = Promise.resolve()
  private pumping: Promise<void> | null = null
  private pumpAgain = false
  private syncEvents: SyncEvent[] = []
  private batching = 0
  /** The batch of timer events being applied, until its state is final. */
  private batchRun: Promise<void> | null = null
  private dirty = false
  private disposed = false
  private shuttingDown: Promise<void> | null = null
  private readonly powerListeners: Array<[PowerEvent, () => void]> = []
  /** The sign-in or sign-out running now; the next one waits for it, the same one joins it. */
  private accountOp: { kind: 'signIn' | 'signOut'; done: Promise<unknown> } | null = null
  /** Starts and switches in flight: an account change waits for them. */
  private readonly timerOps = new Set<Promise<unknown>>()
  private readonly server: ServerSetting
  /** The last answer from the server, and the last one with nothing left to send. */
  private reachedAt: number | null = null
  private lastSyncAt: number | null = null
  /** The timer ran at its last change: a change to stopped is a stop to remember. */
  private wasRunning = false
  /** Set while the company's status stops the timer, so the stop says so. */
  private stoppingForStatus = false
  /** The last thumbnail fetched, as a data: URL. */
  private thumb: { id: string; url: string } | null = null
  /** Screenshot id → how many displays it composites, for the ones this device took. */
  private readonly shotDisplays = new Map<string, number>()

  constructor(private readonly deps: TrackerDeps) {
    this.fs = deps.fs ?? nodeFs
    this.log = deps.log ?? ((message, error) => console.error(message, error ?? ''))
    this.server = deps.server ?? new ServerSetting(DEFAULT_SERVER_URL)
    this.net = watchReachability(deps.client, (reached) => {
      if (reached) this.onReached()
      this.setOnline(reached)
    })
  }

  /* ---------- lifecycle ---------- */

  /**
   * Loads the session, the outbox and the timer. With a saved token the person is signed in
   * (offline too, from the cached settings) and a timer left running is reconciled: after a gap
   * longer than `idleMinutes` since the last sign of life (a crash), the idle prompt opens.
   */
  async start(): Promise<void> {
    this.cache = await this.loadCache()
    await this.loadConfig()
    const token = await this.deps.tokens.load().catch((e: unknown) => {
      this.log('Could not read the device token', e)
      return null
    })
    await this.openSession()
    await this.sweepShots()
    this.attachPower()
    const timer = this.session!.timer
    this.wasRunning = timer.state().status === 'running'
    if (token) {
      this.signedIn = true
      if (this.cache.me) this.applyMe(this.cache.me)
      this.startLoops()
      this.recoverRunning()
      // Offline at launch too, the cached status says whether tracking may run.
      if (this.cache.me && isReadOnly(this.cache.me)) this.bg(this.onReadOnly())
      this.bg(this.afterLaunch())
    } else {
      const st = timer.state()
      // A timer left running without a token (one kept in memory only) can't go on.
      if (st.status === 'running') await timer.stop(new Date(this.lastAliveFor(st)))
    }
    this.emitView()
  }

  /** Stops everything this tracker runs; nothing is flushed (see `shutdown`). */
  dispose(): void {
    if (this.disposed) return
    this.stopLoops()
    this.stopSensing()
    this.disposed = true
    for (const [event, fn] of this.powerListeners) this.deps.powerMonitor.removeListener?.(event, fn)
    this.powerListeners.length = 0
    this.session?.off()
    this.viewListeners.clear()
  }

  /**
   * The app ends (a quit, or the OS ending the session): stop the timer at this instant, queue
   * what was counted, try to send it for `drainMs` (0 when the session ends without waiting),
   * then dispose. Called again while it runs, it returns the same run.
   */
  shutdown(opts: { drainMs?: number } = {}): Promise<void> {
    this.shuttingDown ??= this.doShutdown(opts.drainMs ?? SHUTDOWN_DRAIN_MS)
    return this.shuttingDown
  }

  private async doShutdown(drainMs: number): Promise<void> {
    if (this.signedIn && !this.disposed) {
      try {
        await this.stopTimer()
        await this.settleBlocks(true)
        if (drainMs > 0) await this.drain(drainMs)
      } catch (e) {
        this.log('Shutdown flush failed', e)
      }
    }
    // The last stop and selection are in the session file before the process ends.
    await this.cacheWrite
    this.dispose()
  }

  /** Resolves once the background work in flight (flushes, sync, refreshes) is done. */
  async settled(): Promise<void> {
    for (let round = 0; round < 1000; round++) {
      await Promise.resolve()
      const pending: Array<Promise<unknown>> = [...this.tasks]
      if (this.pumping) pending.push(this.pumping)
      if (pending.length === 0) return
      await Promise.allSettled(pending)
    }
  }

  /* ---------- bridge commands ---------- */

  async getView(): Promise<AppView> {
    return this.view()
  }

  onView(cb: (v: AppView) => void): () => void {
    this.viewListeners.add(cb)
    return () => void this.viewListeners.delete(cb)
  }

  /**
   * Signs in through Clerk (`tokenSource`), then trades the token for a device key. Runs once
   * even when called twice at the same time; waits for a sign-out in flight.
   */
  signIn(): Promise<BridgeResult> {
    return this.account('signIn', () => this.doSignIn())
  }

  private async doSignIn(): Promise<BridgeResult> {
    const session = this.session
    if (!session) return this.failure('auth.generic', 'generic')
    if (this.signedIn) return this.failure('desktop.error.alreadySignedIn', 'generic')
    this.removeNotice('account_incomplete')
    // The Clerk token goes from the source to the exchange and nowhere else (never stored, never logged).
    const got = await signInWithClerk({
      source: this.deps.tokenSource,
      exchange: (req) => this.net.deviceExchange(req),
      device: { deviceName: this.deps.deviceName, platform: this.deps.platform },
      endClerkSession: () => this.endClerkSession(),
      log: (message) => this.log(message),
    })
    if (!got.ok) return this.signInRefused(got.failure)
    const login = got.login
    // A new session: answers to anything asked before this point are ignored from now on.
    this.epoch++
    try {
      // Writes still in flight must land before the outbox may be moved aside. Not `settled()`:
      // a server sign-out queued behind this sign-in is one of the background tasks.
      await this.quiesce()
      const userId = login.me.user.id
      // The outbox belongs to the person who queued it: another person starts with a fresh one.
      if (this.cache.userId !== null && !sameId(this.cache.userId, userId)) await this.switchPerson(this.cache.userId)
      await this.deps.tokens.save(login.token)
      let me = login.me
      try {
        me = await this.net.me()
      } catch (e) {
        if (!(e instanceof QuartNetworkError)) this.log('Could not refresh the account after sign-in', e)
      }
      // A language picked on the sign-in screen becomes this person's own choice.
      const localeFor = this.cache.locale !== null && this.cache.localeFor === null ? userId : this.cache.localeFor
      this.cache = { ...this.cache, userId, me, localeFor }
      this.saveCache()
      // The outbox is this person's from here on (on disk too), so their set-aside queue may join it.
      await this.cacheWrite
      await this.restoreSetAside(userId)
      const { engine, timer } = this.session!
      await timer.load()
      this.signedIn = true
      this.readOnly = false
      this.removeNotice('signed_out')
      this.applyMe(me)
      await timer.reconcile().catch((e: unknown) => this.log('Reconcile failed', e))
      engine.resume()
      engine.wake()
      this.startLoops()
      this.applyState()
      if (isReadOnly(me)) this.bg(this.onReadOnly())
      this.bg(this.pumpSync())
      this.bg(this.refreshSummary())
      this.emitView()
      return { ok: true }
    } catch (e) {
      this.log('Sign-in failed', e)
      if (!this.signedIn) await this.deps.tokens.clear().catch(() => undefined)
      return this.failure('auth.generic', 'generic')
    }
  }

  /**
   * Signs out of Clerk, then stops the timer, tries to send the queue for a moment, keeps what
   * is left and forgets the device key. Clerk's sign-out is best effort: it starts first, but
   * neither its failure nor its silence holds the device's sign-out.
   */
  async signOut(): Promise<void> {
    await this.account('signOut', async () => {
      const clerk = this.endClerkSession()
      if (this.signedIn) await this.endSession(true)
      await clerk
    })
  }

  /** What the window says when a sign-in ends without a device key (`auth/clerk-sign-in.ts`). */
  private signInRefused(failure: ClerkSignInFailure): BridgeResult {
    switch (failure) {
      case 'cancelled':
        return { ok: false, code: 'cancelled', error: '' }
      case 'offline':
        return this.failure('desktop.error.signInOffline', 'offline')
      case 'unauthorized':
        return this.failure('desktop.error.signInUnconfirmed', 'unauthorized')
      case 'account_incomplete':
        // Said by a notice, whose button opens the web app's /finish.
        this.addNotice('account_incomplete')
        return this.failure('desktop.notice.accountIncomplete.body', 'account_incomplete')
      case 'account_deactivated':
        return this.failure('auth.deactivated', 'account_deactivated')
      case 'seller_account':
        return this.failure('desktop.error.sellerAccount', 'seller_account')
      case 'company_suspended':
        return { ok: false, code: 'suspended', error: this.text('company.suspended', { email: this.sellerContact() }) }
      case 'clerk_unavailable':
        return this.failure('desktop.error.clerkUnavailable', 'clerk_unavailable')
      case 'generic':
        return this.failure('auth.generic', 'generic')
    }
  }

  /** Ends Clerk's session, best effort: a failure is logged (its class and message only), a silence cut short. */
  private endClerkSession(): Promise<void> {
    const ended = Promise.resolve()
      .then(() => this.deps.tokenSource.signOut())
      .catch((e: unknown) => this.log(`Could not sign out of Clerk (${describe(e)})`))
    return this.race(ended, CLERK_SIGN_OUT_MS)
  }

  /** Starts the timer (switches while running). Refused while read-only; throws while signed out. */
  async startTimer(projectId: string, taskId: string | null): Promise<void> {
    await this.begin(projectId, taskId, (timer) => timer.start(projectId, taskId))
  }

  async switchTo(projectId: string, taskId: string | null): Promise<void> {
    await this.begin(projectId, taskId, (timer) => timer.switchTo(projectId, taskId))
  }

  async stop(): Promise<void> {
    if (!this.signedIn) return
    await this.stopTimer()
    this.bg(this.syncThenSummary())
  }

  async resolveIdle(choice: IdleResolution): Promise<void> {
    const p = this.prompt
    const session = this.session
    if (!p || !session) return
    if (choice === 'keep') {
      this.keepPrompt(this.nowMs())
      this.bg(this.settleBlocks(false))
      this.emitView()
      return
    }
    // Never decided on the transient "stopped" of a batch of sync events (an adopted tail).
    const st = await this.timerAfterBatch()
    if (choice === 'discard_continue' && st.status === 'running' && this.isKnownProject(st.projectId, st.taskId)) {
      // A start like any other: refused during a sign-in or sign-out, while read-only, or
      // without the macOS permissions. It discards the prompt first.
      await this.begin(st.projectId, st.taskId, (timer) => timer.start(st.projectId, st.taskId))
    }
    // Discarded in any case, also when the start was refused.
    if (this.prompt) await this.discardPrompt()
    this.emitView()
  }

  /**
   * Deletes one of the person's screenshots, with its 10-minute slot (online only). The outbox
   * is drained first, so nothing queued still refers to the entries the deletion changes; the
   * answer's running entry (a new id after a split, or a trimmed start) becomes the timer's.
   */
  async deleteScreenshot(id: string): Promise<BridgeResult> {
    const session = this.session
    if (!this.signedIn || !session) return this.failure('auth.generic', 'generic')
    const epoch = this.epoch
    session.engine.wake()
    await this.pumpSync()
    if (epoch !== this.epoch) return this.failure('auth.generic', 'generic')
    if (session.outbox.size() > 0) {
      return this.online
        ? this.failure('desktop.error.deleteSyncPending', 'sync_pending')
        : this.failure('desktop.error.deleteOffline', 'offline')
    }
    const slot = await this.slotOf(id)
    if (epoch !== this.epoch) return this.failure('auth.generic', 'generic')
    const provisional = slot !== null && !this.deletedSlots.has(slot)
    // Held from now on: a block of the slot flushed while the request runs must not be sent.
    if (slot !== null) this.deletedSlots.add(slot)
    let res: ScreenshotDeleteResponse
    try {
      res = await this.net.deleteScreenshot(id)
      if (!res || typeof res !== 'object') throw new QuartNetworkError('Unexpected answer from the server')
    } catch (e) {
      if (provisional) this.deletedSlots.delete(slot)
      return this.deleteFailure(e, epoch)
    }
    // The session ended meanwhile: the next one learns the deletion from the server itself.
    if (epoch !== this.epoch) return this.failure('auth.generic', 'generic')
    try {
      await this.applyDeletion(res, slot)
    } catch (e) {
      this.log('Could not apply a screenshot deletion', e)
    }
    this.screenshots = this.screenshots.filter((s) => !sameId(s.id, id))
    this.bg(this.refreshSummary())
    this.emitView()
    return { ok: true }
  }

  async setLocale(locale: Locale): Promise<void> {
    this.cache = { ...this.cache, locale, localeFor: this.signedIn ? this.cache.userId : null }
    this.saveCache()
    this.emitView()
  }

  /** The address the API client uses now. */
  serverUrl(): string {
    return this.server.url
  }

  /**
   * Sets the server address (null: the build's default). Only while signed out: the session,
   * the queue and the token all belong to one server. Saved in config.json next to the outbox.
   */
  async setServerUrl(url: string | null): Promise<BridgeResult> {
    // A packaged build talks to its one server (its Clerk instance is that server's).
    if (!this.deps.customServer) return this.failure('auth.generic', 'generic')
    if (this.signedIn || this.accountOp) return this.failure('desktop.error.serverWhileSignedIn', 'signed_in')
    const next = url === null ? null : parseServerUrl(url)
    if (url !== null && next === null) return this.failure('desktop.error.serverUrl', 'invalid_url')
    // Changes still queued belong to this server: another one would take (and acknowledge) them.
    const changes = (next ?? this.server.defaultUrl) !== this.server.url
    if (changes && (this.session?.outbox.size() ?? 0) > 0) {
      return this.failure('desktop.error.serverChangesWaiting', 'changes_waiting')
    }
    this.server.set(next)
    try {
      await this.saveConfig()
    } catch (e) {
      this.log('Could not save the server address', e)
    }
    this.emitView()
    return { ok: true }
  }

  /** Opens the web dashboard of the current server in the default browser. */
  async openWebDashboard(): Promise<void> {
    await this.openWeb('')
  }

  /** Opens a page of the current server's web app (under its path) in the default browser. */
  private async openWeb(page: '' | '/finish'): Promise<void> {
    let url: URL
    try {
      url = new URL(page === '' ? this.server.url : this.server.url.replace(/\/+$/, '') + page)
    } catch {
      return
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return
    try {
      await this.deps.openExternal?.(url.href)
    } catch (e) {
      this.log('Could not open the web app', e)
    }
  }

  /**
   * The thumbnail of one of today's screenshots as a data: URL, downloaded here from its signed
   * link (the renderer never goes to the network). Only images, at most MAX_THUMB_BYTES; the
   * last one is kept.
   */
  async shotThumb(id: string): Promise<string | null> {
    const fetchImage = this.deps.fetchImage
    if (!this.signedIn || !fetchImage) return null
    const shot = this.screenshots.find((s) => sameId(s.id, id))
    if (!shot) return null
    if (this.thumb && sameId(this.thumb.id, shot.id)) return this.thumb.url
    const epoch = this.epoch
    try {
      const link = new URL(shot.thumbUrl)
      if (link.protocol !== 'https:' && link.protocol !== 'http:') return null
      const { contentType, bytes } = await fetchImage(link.href)
      // Asked for by the previous session: never shown to the next person.
      if (epoch !== this.epoch || !this.signedIn) return null
      const type = contentType.split(';')[0]!.trim().toLowerCase()
      if (!THUMB_TYPES.has(type) || bytes.byteLength === 0 || bytes.byteLength > MAX_THUMB_BYTES) return null
      const url = `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
      this.thumb = { id: shot.id, url }
      return url
    } catch {
      // A missing thumbnail only leaves the drawn placeholder in the window.
      return null
    }
  }

  /**
   * Reads the macOS permissions again (the app regained focus, or the machine woke). It clears the
   * permission notice once both are granted; it never adds one, because the notice answers a refused start.
   */
  recheckPermissions(): void {
    if (this.disposed || !this.notices.some((n) => n.kind === 'mac_permissions')) return
    this.refreshMacPermissions(false)
  }

  /** Runs the button of a notice: the permission notice opens the System Settings pane still missing. */
  async runNoticeAction(id: string): Promise<void> {
    const n = this.notices.find((x) => x.id === id)
    // A Clerk account with no company yet: finish creating it (or accept the invitation) on the web.
    if (n?.kind === 'account_incomplete') return this.openWeb('/finish')
    if (!n || n.kind !== 'mac_permissions') return
    const kind = this.macMissing[0] ?? 'screen'
    try {
      await this.deps.openExternal?.(macSettingsUrl(kind))
    } catch (e) {
      this.log('Could not open System Settings', e)
    }
  }

  /** True when a start must be refused. `announce` adds the notice; a granted state always removes it. */
  private refreshMacPermissions(announce: boolean): boolean {
    const check = this.deps.checkMacPermissions
    if (!check) return false
    let missing: MacPermissionKind[]
    try {
      missing = missingMacPermissions(check())
    } catch (e) {
      // Unreadable permissions must not lock the person out of tracking.
      this.log('Could not read the macOS permissions', e)
      return false
    }
    this.macMissing = missing
    if (missing.length === 0) {
      this.removeNotice('mac_permissions')
      return false
    }
    if (announce) this.addNotice('mac_permissions')
    else this.emitView()
    return true
  }

  async dismissNotice(id: string): Promise<void> {
    const n = this.notices.find((x) => x.id === id)
    if (!n || STATE_NOTICES.includes(n.kind)) return
    if (n.kind === 'capture_failed') this.captureNoticeMuted = true
    this.notices = this.notices.filter((x) => x !== n)
    this.emitView()
  }

  /* ---------- the view ---------- */

  view(): AppView {
    const now = this.nowMs()
    const locale = this.locale()
    const me = this.signedIn ? this.cache.me : null
    const timer: TimerState = this.session?.timer.state() ?? { status: 'stopped' }
    const live = this.liveSeconds(now, timer)
    const summary = this.signedIn ? this.summary?.data : undefined
    const lastShot = this.signedIn ? latestShot(this.screenshots) : null
    return {
      signedIn: this.signedIn,
      locale,
      platform: this.deps.platform,
      user: me ? { name: me.user.name, email: me.user.email, locale } : null,
      company: me ? { name: me.company.name, status: me.company.status, tracking: me.company.tracking } : null,
      projects: me ? me.projects : [],
      timer,
      today: { workedSeconds: (summary?.today.workedSeconds ?? 0) + live, activity: this.recentActivity(now) },
      week: { workedSeconds: (summary?.week.workedSeconds ?? 0) + live },
      lastShot,
      lastShotDisplays: this.lastShotDisplays(lastShot),
      idlePrompt: this.prompt ? { idleSince: iso(this.prompt.idleSince) } : null,
      notices: this.notices.map((n) => this.noticeView(n, locale)),
      online: this.online,
      pending: this.session?.outbox.size() ?? 0,
      lastSyncAt: this.signedIn && this.lastSyncAt !== null ? iso(this.lastSyncAt) : null,
      persistentSession: this.deps.tokens.persistent ?? true,
      serverUrl: this.server.url,
      defaultServerUrl: this.server.defaultUrl,
      lastStoppedAt: this.cache.lastStop?.at ?? null,
      lastStopByStatus: this.cache.lastStop?.byStatus ?? false,
      lastSelection: this.cache.lastSelection,
      lastEmail: this.cache.me?.user.email ?? null,
      sellerContact: this.sellerContact(),
    }
  }

  /* ---------- session ---------- */

  private async openSession(): Promise<void> {
    const { dataDir, clock } = this.deps
    const outbox = await Outbox.open(join(dataDir, OUTBOX_FILE), { fs: this.fs, now: () => clock.now() })
    if (outbox.corruptBackup) {
      this.log(`The outbox could not be read; it was moved to ${outbox.corruptBackup}`)
      this.addNotice('outbox_corrupt')
    }
    const timer = new TimerService({
      outbox,
      client: this.net,
      clock,
      store: createFileTimerStore(join(dataDir, TIMER_FILE), this.fs),
      newId: this.deps.newId,
      platform: this.deps.platform,
      // An unanswered idle prompt says when the person left: after a sleep, a crash, or walking away.
      lastAlive: (s) => (this.prompt && sameId(this.prompt.entryId, s.entryId) ? new Date(this.prompt.idleSince) : null),
    })
    await timer.load()
    const engine = new SyncEngine({
      outbox,
      client: this.net,
      clock,
      // Only this session's engine reports to the tracker (a previous person's never does).
      onEvent: (e) => {
        if (this.session?.engine === engine) this.syncEvents.push(e)
      },
      readFile: (p) => this.fs.readFile(p),
      removeFile: (p) => removeWithRetry(this.fs, p),
    })
    const off = timer.onChange((s) => this.onTimerChange(s))
    this.session = { outbox, timer, engine, off }
  }

  /**
   * Another person signs in: the previous person's queue is set aside and everything starts
   * fresh. It is never sent under another person's token and never deleted: it waits in
   * `outbox.prev-<their id>-<time>.json`, with the server it was queued for, until they sign in
   * on this computer again (`restoreSetAside`).
   */
  private async switchPerson(previousUserId: string): Promise<void> {
    const old = this.session!
    old.off()
    // A reconcile of the previous person's timer still in flight must not write timer.json (the
    // next person's now), nor the outbox file once it is set aside.
    old.timer.detach()
    await old.outbox.close()
    const file = join(this.deps.dataDir, OUTBOX_FILE)
    try {
      if (old.outbox.size() > 0) {
        const stamp = iso(this.nowMs()).replace(/[:.]/g, '-')
        const aside = join(this.deps.dataDir, `${setAsidePrefix(previousUserId)}${stamp}.json`)
        // Written whole (tmp, flush, rename) before the outbox goes: a crash leaves both, never neither.
        const text = outboxFileText(old.outbox.list(), old.outbox.acceptedEntryIds(), {
          userId: previousUserId,
          serverUrl: this.server.url,
        })
        await writeAtomic(this.fs, aside, text)
        await removeWithRetry(this.fs, file)
        this.log(`Signed in as another person: the previous queue was moved to ${aside}`)
      } else {
        await this.fs.rm(file, { force: true })
      }
      await this.fs.rm(join(this.deps.dataDir, TIMER_FILE), { force: true })
    } catch (e) {
      // Failed half-way (a full disk, a locked file): nothing is lost, the queue is still on the
      // disk (in outbox.json, set aside, or both: restoring skips an op it already has). The
      // tracker must not stay on the closed outbox and the detached timer, or nobody could sign
      // in any more: the session is opened again from the disk, and this sign-in fails.
      this.session = null
      await this.openSession()
      this.wasRunning = this.session!.timer.state().status === 'running'
      throw e
    }
    this.resetTracking()
    // The previous person's last project, stop and language are theirs, not the next person's
    // (a language picked on the sign-in screen, by nobody yet, is kept for this sign-in).
    const pickedHere = this.cache.localeFor === null
    this.cache = {
      ...this.cache,
      lastSelection: null,
      lastStop: null,
      locale: pickedHere ? this.cache.locale : null,
      localeFor: null,
    }
    this.session = null
    await this.openSession()
    this.wasRunning = false
  }

  private resetTracking(): void {
    this.stopSensing()
    this.acc = new ActivityAccumulator({ blockSeconds: BLOCK_SECONDS })
    this.segments = []
    this.counting = null
    this.prompt = null
    this.dropHeld(() => true)
    this.deletedSlots.clear()
    this.lastSent.clear()
    this.recentInput.clear()
    this.shots = null
    this.activeBlock = null
    this.summary = null
    this.runs = []
    this.screenshots = []
    this.thumb = null
    this.shotDisplays.clear()
    this.lastSyncAt = null
    this.notices = []
    this.readOnly = false
  }

  /** Signed out: stop the timer (queued), keep the queue, stop every loop, forget the token. */
  private async endSession(drain: boolean): Promise<void> {
    // Answers to the session's requests still in flight (me, the summary, a heartbeat) are ignored.
    this.epoch++
    await this.stopTimer()
    await this.settleBlocks(true)
    if (drain) await this.drain(SIGN_OUT_DRAIN_MS)
    this.signedIn = false
    this.readOnly = false
    this.stopLoops()
    this.applyState()
    try {
      await this.deps.tokens.clear()
    } catch (e) {
      this.log('Could not delete the device token', e)
    }
    this.summary = null
    this.runs = []
    this.screenshots = []
    this.thumb = null
    this.lastSyncAt = null
    this.removeNotice('company_read_only', 'company_suspended', 'other_device', 'stop_rejected', 'capture_failed')
    this.emitView()
  }

  private async afterLaunch(): Promise<void> {
    await this.refreshMe()
    await this.session?.timer.reconcile().catch((e: unknown) => this.log('Reconcile failed', e))
    await this.pumpSync()
    await this.refreshSummary()
  }

  /** At launch with a running timer: count from now, or ask about the gap since the last sign of life. */
  private recoverRunning(): void {
    const st = this.runningState()
    if (!st) return
    const now = this.nowMs()
    const since = this.lastAliveFor(st)
    if (now - since > this.idleMs()) {
      this.prompt = { idleSince: since, entryId: st.entryId, awake: [{ from: now, to: null }] }
    } else this.applyState(now)
  }

  private lastAliveFor(st: Running): number {
    const now = this.nowMs()
    const last = this.cache.lastAliveAt ? Date.parse(this.cache.lastAliveAt) : Number.NaN
    if (!Number.isFinite(last)) return now
    return Math.min(now, Math.max(last, Date.parse(st.startedAt) + SECOND_MS))
  }

  /* ---------- timer ---------- */

  private async begin(
    projectId: string,
    taskId: string | null,
    act: (timer: TimerService) => Promise<TimerState>,
  ): Promise<void> {
    // Never in the middle of a sign-in or sign-out (its drain, a person switch).
    if (this.accountOp) {
      this.addNotice('account_busy')
      return
    }
    const session = this.session
    if (!this.signedIn || !session) throw new Error('Not signed in')
    if (this.readOnly) {
      this.addNotice(companyNotice(this.cache.me))
      return
    }
    // macOS: no tracking until Screen Recording and Accessibility are both granted.
    if (this.refreshMacPermissions(true)) return
    this.checkProject(projectId, taskId)
    const run = (async () => {
      // Starting or switching is not an answer to an open prompt: its span is discarded first.
      if (this.prompt) await this.discardPrompt()
      try {
        await act(session.timer)
      } finally {
        // Also when the timer refused the change: counting follows whatever it holds now.
        this.applyState()
      }
    })()
    this.timerOps.add(run)
    try {
      await run
    } finally {
      this.timerOps.delete(run)
    }
    this.bg(this.syncThenSummary())
  }

  /** Sends the change, then fetches the totals that now hold it. */
  private async syncThenSummary(): Promise<void> {
    await this.pumpSync()
    await this.refreshSummary()
  }

  private checkProject(projectId: string, taskId: string | null): void {
    const project = this.cache.me?.projects.find((p) => sameId(p.id, projectId))
    if (!project) throw new Error('Unknown project')
    if (taskId !== null && !project.tasks.some((k) => sameId(k.id, taskId))) throw new Error('Unknown task')
  }

  private isKnownProject(projectId: string, taskId: string | null): boolean {
    try {
      this.checkProject(projectId, taskId)
      return true
    } catch {
      return false
    }
  }

  /**
   * The timer's state once the batch of sync events being applied is over: a refused entry and
   * its adoption arrive as two changes, and the "stopped" between them is not the truth.
   */
  private async timerAfterBatch(): Promise<TimerState> {
    while (this.batchRun) await this.batchRun
    return this.timerState()
  }

  /**
   * Stops the timer now. With the idle prompt open the person never answered it: the span is
   * discarded and the entry stops at `idleSince` (quit, sign-out, 401, read-only, Stop).
   */
  private async stopTimer(): Promise<void> {
    const session = this.session
    if (!session) return
    if (this.prompt) {
      const pressed = this.nowMs()
      await this.discardPrompt()
      // Whatever still runs (an entry adopted meanwhile) stops too; nothing if it already did.
      if (this.timerState().status === 'running') {
        try {
          await session.timer.stop(new Date(pressed))
        } finally {
          this.applyState()
        }
      }
      return
    }
    const now = this.nowMs()
    // Nothing more is recorded from the press on, even while the stop is being written.
    if (this.counting !== null) {
      this.closeCount(now)
      this.stopSensing()
      this.bg(this.settleBlocks(true))
    }
    try {
      await session.timer.stop(new Date(now))
    } finally {
      this.applyState()
    }
  }

  /**
   * The prompt ends without an explicit answer, or with a discard: the span since `idleSince`
   * goes. The entry stops there (at least 1 s after its start), and screenshots taken in the
   * span are dropped. If the stop can't be written the prompt stays open.
   */
  private async discardPrompt(): Promise<void> {
    const p = this.prompt
    const session = this.session
    if (!p || !session) return
    const pressed = this.nowMs()
    // Read once a batch of sync events is applied: its transient "stopped" would skip the stop
    // and leave the adopted tail running, the idle span billed.
    const st = await this.timerAfterBatch()
    // The prompt follows the running timer under a new id (an adopted tail): that one stops.
    if (st.status === 'running' && (sameId(st.entryId, p.entryId) || this.prompt === p)) {
      const at = Math.min(pressed, Math.max(p.idleSince, Date.parse(st.startedAt) + SECOND_MS))
      try {
        await session.timer.stop(new Date(at))
      } finally {
        this.applyState()
      }
    }
    if (this.prompt === p) this.dropPrompt()
  }

  /** Closes the prompt as discarded; nothing runs any more for its entry. */
  private dropPrompt(): void {
    const p = this.prompt
    if (!p) return
    this.prompt = null
    // Shots taken while nobody was there go with the discarded span.
    this.dropHeld((h) => h.takenAt >= p.idleSince)
    // The blocks that waited for the decision can go now.
    this.bg(this.settleBlocks(true))
    this.emitView()
  }

  private onTimerChange(s: TimerState): void {
    if (s.status === 'running') {
      this.removeNotice('other_device', 'stop_rejected', 'account_busy')
      this.rememberSelection(s.projectId, s.taskId)
    } else {
      if (this.wasRunning) this.rememberStop(s.pendingStop?.at ?? iso(this.nowMs()), this.stoppingForStatus)
      if (s.otherDevice) this.showOtherDevice(s.otherDevice)
      if (s.stopRejected) this.addNotice('stop_rejected')
    }
    this.wasRunning = s.status === 'running'
    this.applyState()
    this.emitView()
  }

  private rememberSelection(projectId: string, taskId: string | null): void {
    const last = this.cache.lastSelection
    if (last && sameId(last.projectId, projectId) && sameId(last.taskId ?? '', taskId ?? '')) return
    this.cache = { ...this.cache, lastSelection: { projectId, taskId } }
    this.saveCache()
  }

  private rememberStop(at: string, byStatus: boolean): void {
    this.cache = { ...this.cache, lastStop: { at, byStatus } }
    this.saveCache()
  }

  private runningState(): Running | null {
    const st = this.session?.timer.state()
    return this.signedIn && st?.status === 'running' ? st : null
  }

  private timerState(): TimerState {
    return this.session?.timer.state() ?? { status: 'stopped' }
  }

  /**
   * Makes counting and sensing follow the timer: count the running entry while signed in,
   * awake and with no prompt open. Deferred while sync events are being applied, so the
   * transient "stopped" between a refused entry and its adoption isn't acted on.
   */
  private applyState(at = this.nowMs()): void {
    if (this.disposed) return
    if (this.batching > 0) {
      this.dirty = true
      return
    }
    this.trackRun(at)
    const run = this.runningState()
    if (this.prompt) {
      // Never answered on the person's behalf: the same timer under a new id (an adopted tail,
      // a reconcile) keeps the question open; only a timer that ended elsewhere closes it, as
      // discarded (a closed entry can't be changed any more).
      if (!run) this.dropPrompt()
      else if (!sameId(run.entryId, this.prompt.entryId)) this.prompt.entryId = run.entryId
    }
    const want = run && this.suspendedAt === null && !this.prompt ? run.entryId : null
    if (want === this.counting || (want !== null && this.counting !== null && sameId(want, this.counting))) return
    if (this.counting !== null && want !== null) {
      this.relabel(want, at)
      return
    }
    if (this.counting !== null) {
      this.closeCount(at)
      this.stopSensing()
      this.bg(this.settleBlocks(true))
      return
    }
    this.openCount(want!, at)
    this.startSensing(at)
  }

  /** Opens or closes the timer's current unbroken run (see `runs`). */
  private trackRun(at: number): void {
    const st = this.timerState()
    const last = this.runs[this.runs.length - 1]
    if (st.status === 'running') {
      if (!last || last.until !== null) this.runs.push({ since: Date.parse(st.startedAt), until: null })
    } else if (last && last.until === null) {
      // A stop at an earlier instant (a discarded idle span) ends the run there.
      const stoppedAt = st.pendingStop ? Date.parse(st.pendingStop.at) : Number.NaN
      last.until = Number.isFinite(stoppedAt) ? Math.max(last.since, Math.min(at, stoppedAt)) : at
    }
  }

  private openCount(entryId: string, at: number): void {
    this.acc.setTracking(true, new Date(at))
    this.segments.push({ entryId, from: at, to: null })
    this.counting = entryId
  }

  /** Stops counting at `at`, which may be in the past (the start of an idle span). */
  private closeCount(at: number): void {
    this.acc.setTracking(false, new Date(at))
    for (const s of this.segments) if (s.to === null || s.to > at) s.to = Math.max(at, s.from)
    this.segments = this.segments.filter((s) => s.to === null || s.to > s.from)
    this.counting = null
  }

  /** The running entry changed (a switch, an adopted tail): counting goes on under the new id. */
  private relabel(entryId: string, at: number): void {
    const last = this.segments[this.segments.length - 1]
    if (last && last.to === null) last.to = Math.max(at, last.from)
    this.segments = this.segments.filter((s) => s.to === null || s.to > s.from)
    this.segments.push({ entryId, from: at, to: null })
    this.counting = entryId
  }

  /** Time from `from` on, counted under `oldId`, is now `newId`'s (a deletion split the entry). */
  private relabelFrom(oldId: string, newId: string, from: number): void {
    const out: Segment[] = []
    for (const s of this.segments) {
      if (!sameId(s.entryId, oldId) || (s.to !== null && s.to <= from)) out.push(s)
      else if (s.from >= from) out.push({ ...s, entryId: newId })
      else out.push({ entryId: oldId, from: s.from, to: from }, { entryId: newId, from, to: s.to })
    }
    this.segments = out
    if (this.counting !== null && sameId(this.counting, oldId)) this.counting = newId
  }

  /* ---------- sensing ---------- */

  private startSensing(at: number): void {
    if (this.sensing || this.disposed) return
    this.sensing = true
    this.idle.reset(new Date(at))
    this.quietSince = at
    this.lastSampleAt = at
    this.enterBlock(at)
    // Moments that passed while not tracking are skipped, never caught up.
    if (this.shots) this.shots.times = this.shots.times.filter((x) => x >= at)
    try {
      this.deps.inputHook.start((kind, when) => this.onInput(kind, when))
    } catch (e) {
      this.log('The input hook could not start', e)
    }
    this.sampleLoop = this.every(SAMPLE_MS, 'sample', () => this.sampleTick())
  }

  private stopSensing(): void {
    if (!this.sensing) return
    this.sensing = false
    this.sampleLoop?.()
    this.sampleLoop = null
    try {
      this.deps.inputHook.stop()
    } catch (e) {
      this.log('The input hook could not stop', e)
    }
  }

  private onInput(kind: InputKind, when: Date): void {
    if (!this.sensing || this.counting === null) return
    const at = when.getTime()
    if (!Number.isFinite(at)) return
    this.locked = false
    // An idle span that ended with this input is still a span: check before forgetting it.
    const idle = this.idle.check(when)
    if (idle) {
      this.openPrompt(idle.idleSince.getTime(), at)
      return
    }
    this.acc.onInput(kind, when)
    this.idle.onInput(when)
    if (at > this.quietSince) this.quietSince = at
    this.recentInput.add(Math.floor(at / 1000))
  }

  /** A new block: the latest settings apply from here, and its screenshot moments are planned. */
  private enterBlock(at: number): void {
    const block = blockOf(at)
    if (block === this.activeBlock) return
    this.activeBlock = block
    this.active = this.latest
    this.idle.setIdleMinutes(this.active.idleMinutes)
    const times = planShots(new Date(block), this.active.screenshotsPer10Min, this.deps.rand)
      .map((d) => d.getTime())
      .filter((x) => x >= at)
    this.shots = { block, times, taken: 0 }
  }

  private async sampleTick(): Promise<void> {
    if (!this.sensing || this.sampling) return
    const now = this.nowMs()
    this.enterBlock(now)
    const seconds = Math.min((now - this.lastSampleAt) / 1000, (2 * SAMPLE_MS) / 1000)
    this.lastSampleAt = now
    this.sampling = true
    try {
      const sample = await this.deps.sampler.sample({ includeTitle: this.includeTitle() })
      // The company may have turned titles off while the window was being read.
      if (sample && this.sensing) {
        this.acc.onAppSample(this.includeTitle() ? sample : { app: sample.app, title: null }, new Date(now), seconds)
      }
    } catch (e) {
      this.log('Window sampling failed', e)
    } finally {
      this.sampling = false
    }
    this.emitView()
  }

  /* Privacy-reducing changes apply at once; the rest from the next block. */
  private includeTitle(): boolean {
    return this.active.trackWindowTitles && this.latest.trackWindowTitles
  }
  private blur(): boolean {
    return this.active.blurScreenshots || this.latest.blurScreenshots
  }
  private shotCap(): number {
    return Math.min(this.active.screenshotsPer10Min, this.latest.screenshotsPer10Min)
  }
  private idleMs(): number {
    const m = Number.isFinite(this.active.idleMinutes) ? this.active.idleMinutes : SAFE_TRACKING.idleMinutes
    return Math.min(60, Math.max(1, m)) * 60_000
  }

  /* ---------- idle prompt ---------- */

  private openPrompt(idleSince: number, at: number): void {
    const entryId = this.counting
    if (entryId === null || this.prompt) return
    const since = Math.min(idleSince, at)
    this.closeCount(since)
    this.stopSensing()
    this.prompt = { idleSince: since, entryId, awake: [{ from: since, to: null }] }
    this.emitView()
  }

  /**
   * The person answered "keep": the prompt's awake spans are counted again and marked idle up
   * to `at`, and counting and sensing go on from there. Only an explicit answer keeps.
   */
  private keepPrompt(at: number): void {
    const p = this.prompt
    if (!p) return
    this.prompt = null
    p.awake.forEach((span, i) => {
      const last = i === p.awake.length - 1
      if (last && span.to === null) {
        this.openCount(p.entryId, Math.min(span.from, at))
        return
      }
      const to = span.to ?? at
      if (to > span.from) {
        this.openCount(p.entryId, span.from)
        this.closeCount(to)
      }
    })
    this.acc.onIdleSpan(new Date(p.idleSince), new Date(at))
    if (this.counting !== null) this.startSensing(at)
  }

  /* ---------- power ---------- */

  private attachPower(): void {
    const on = (event: PowerEvent, fn: () => void) => {
      this.deps.powerMonitor.on(event, fn)
      this.powerListeners.push([event, fn])
    }
    on('suspend', () => this.onSuspend(this.nowMs()))
    on('resume', () => {
      this.recheckPermissions()
      this.onResume(this.nowMs())
    })
    // A locked screen captures nothing worth keeping; idle detection handles the time.
    on('lock-screen', () => {
      this.locked = true
    })
    on('unlock-screen', () => {
      this.locked = false
    })
  }

  private onSuspend(at: number): void {
    if (this.suspendedAt !== null || this.disposed) return
    this.suspendedAt = at
    const span = this.prompt?.awake[this.prompt.awake.length - 1]
    if (span && span.to === null) span.to = Math.max(at, span.from)
    if (this.runningState()) this.markAlive(this.prompt ? this.prompt.idleSince : at)
    this.applyState(at)
    this.emitView()
  }

  private onResume(at: number): void {
    const since = this.suspendedAt
    if (since === null || this.disposed) return
    this.suspendedAt = null
    this.lastTickAt = at
    const run = this.runningState()
    if (this.prompt) this.prompt.awake.push({ from: Math.max(at, since), to: null })
    else if (run && at - since > this.idleMs()) {
      this.prompt = { idleSince: since, entryId: run.entryId, awake: [{ from: at, to: null }] }
    } else this.applyState(at)
    if (this.signedIn && this.session) {
      const { engine, timer } = this.session
      engine.wake()
      this.bg(this.refreshMe())
      this.bg(timer.reconcile())
      this.bg(this.pumpSync())
    }
    this.emitView()
  }

  /* ---------- loops ---------- */

  private every(ms: number, name: string, fn: () => Promise<unknown>): () => void {
    return this.deps.scheduleEvery(ms, () => {
      const run = fn().catch((e: unknown) => this.log(`${name} failed`, e))
      this.bg(run)
      return run
    })
  }

  private startLoops(): void {
    if (this.loops.length > 0 || this.disposed) return
    this.lastTickAt = this.nowMs()
    this.loops = [
      this.every(TICK_MS, 'tick', () => this.tick()),
      this.every(SYNC_MS, 'sync', () => this.pumpSync()),
      this.every(MINUTE_MS, 'minute', () => this.minuteTick()),
      this.every(SETTINGS_MS, 'settings', () => this.refreshMe()),
    ]
  }

  private stopLoops(): void {
    for (const cancel of this.loops) cancel()
    this.loops = []
    this.stopSensing()
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.disposed) return
    this.ticking = true
    try {
      const now = this.nowMs()
      const last = this.lastTickAt
      this.lastTickAt = now
      if (last !== null && this.suspendedAt === null && now - last > CLOCK_JUMP_MS) {
        this.onSuspend(last)
        this.onResume(now)
      }
      if (this.sensing) {
        this.enterBlock(now)
        const idle = this.idle.check(new Date(now))
        if (idle) this.openPrompt(idle.idleSince.getTime(), now)
      }
      for (const s of this.recentInput) if (s * 1000 < now - BLOCK_MS) this.recentInput.delete(s)
      this.maybeCapture(now)
      await this.settleBlocks(false)
    } finally {
      this.ticking = false
    }
  }

  private async minuteTick(): Promise<void> {
    const session = this.session
    if (!this.signedIn || !session) return
    const epoch = this.epoch
    if (session.timer.state().status === 'running' && this.suspendedAt === null) {
      this.markAlive(this.prompt ? this.prompt.idleSince : this.nowMs())
      try {
        await session.timer.heartbeat()
      } catch (e) {
        this.onRequestError(e, 'Heartbeat failed', epoch)
      }
      if (epoch !== this.epoch) return
      // "Starting one elsewhere stops this one" (spec 4.1): learnt within a minute, not at the
      // next refused block. One GET while a timer runs here and the server answers.
      if (this.online) await session.timer.reconcile().catch((e: unknown) => this.log('Reconcile failed', e))
      if (epoch !== this.epoch) return
    }
    await this.refreshSummary()
  }

  private markAlive(at: number): void {
    this.cache = { ...this.cache, lastAliveAt: iso(at) }
    this.saveCache()
  }

  /* ---------- blocks ---------- */

  /**
   * Releases held screenshots and queues the blocks that can go. With `snapshot` and nothing
   * counting, the open block is queued as it stands too. Runs one at a time.
   */
  private settleBlocks(snapshot: boolean): Promise<void> {
    const run = this.settleChain.then(async () => {
      if (this.disposed) return
      await this.releaseHeld()
      await this.flushBlocks(this.nowMs(), snapshot && this.counting === null && this.prompt === null)
    })
    this.settleChain = run.catch((e: unknown) => this.log('Could not queue activity', e))
    return this.settleChain
  }

  /** No idle decision, pending or still possible, can take time before `end` out of the tracked time. */
  private decidedBefore(end: number): boolean {
    if (this.prompt && this.prompt.idleSince < end) return false
    if (this.sensing && this.quietSince < end) return false
    return true
  }

  private async flushBlocks(now: number, snapshot: boolean): Promise<void> {
    const session = this.session
    if (!session) return
    const out: Array<{ block: BlockUpload; complete: boolean }> = []
    // Titles already held in an open block never leave once the company turned them off.
    const titles = this.includeTitle()
    const send = (block: BlockUpload, complete: boolean) =>
      out.push({ block: titles ? block : withoutTitles(block), complete })
    for (const start of this.acc.openBlockStarts()) {
      const b = start.getTime()
      const end = b + BLOCK_MS
      const entryId = this.entryFor(b)
      if (end <= now) {
        if (!this.decidedBefore(end)) continue
        const block = this.acc.flush(start, entryId ?? '', new Date(end))
        if (!entryId) this.log(`No entry for the block at ${iso(b)}; it was not sent`)
        else if (block && !this.deletedSlots.has(b)) send(block, true)
      } else if (snapshot && entryId && !this.deletedSlots.has(b)) {
        const block = this.acc.flush(start, entryId, new Date(now))
        if (block) send(block, false)
      }
    }
    this.prune(now)
    const fresh: BlockUpload[] = []
    for (const { block, complete } of out) {
      const json = JSON.stringify(block)
      if (this.lastSent.get(block.blockStart) !== json) fresh.push(block)
      if (complete) this.lastSent.delete(block.blockStart)
      else this.lastSent.set(block.blockStart, json)
    }
    if (fresh.length === 0) return
    for (let i = 0; i < fresh.length; i += MAX_BLOCKS_PER_UPLOAD) {
      const chunk = fresh.slice(i, i + MAX_BLOCKS_PER_UPLOAD)
      try {
        await session.outbox.enqueue({ kind: 'blocks', blocks: chunk })
      } catch (e) {
        this.log('Could not queue activity blocks', e)
        for (const blk of chunk) this.lastSent.delete(blk.blockStart)
      }
    }
    this.bg(this.pumpSync())
  }

  /** The entry a block goes to: the one counted last inside it (the one running at its end). */
  private entryFor(blockStart: number): string | null {
    const blockEnd = blockStart + BLOCK_MS
    let best: { id: string; end: number } | null = null
    for (const s of this.segments) {
      const lo = Math.max(s.from, blockStart)
      const hi = Math.min(s.to ?? Number.POSITIVE_INFINITY, blockEnd)
      if (hi > lo && (best === null || hi >= best.end)) best = { id: s.entryId, end: hi }
    }
    return best?.id ?? null
  }

  private prune(now: number): void {
    const oldestOpen = this.acc.openBlockStarts()[0]?.getTime() ?? Number.POSITIVE_INFINITY
    const keepFrom = Math.min(oldestOpen, now - BLOCK_MS)
    this.segments = this.segments.filter((s) => s.to === null || s.to > keepFrom)
    for (const slot of this.deletedSlots) if (slot < oldestOpen && slot + BLOCK_MS <= now) this.deletedSlots.delete(slot)
    for (const key of this.lastSent.keys()) if (Date.parse(key) < oldestOpen) this.lastSent.delete(key)
  }

  /* ---------- screenshots ---------- */

  private maybeCapture(now: number): void {
    const plan = this.shots
    if (!this.sensing || this.locked || this.capturing || !plan || plan.block !== blockOf(now)) return
    if (!plan.times.some((x) => x <= now)) return
    plan.times = plan.times.filter((x) => x > now)
    if (plan.taken >= this.shotCap()) return
    plan.taken++
    this.capturing = true
    this.bg(
      this.capture(now).finally(() => {
        this.capturing = false
      }),
    )
  }

  private async capture(at: number): Promise<void> {
    const item: HeldShot = { takenAt: at, block: blockOf(at), op: null, dropped: false }
    this.held.push(item)
    let files: string[] = []
    try {
      const { displays, images } = await this.deps.capturer.captureAll()
      const layout = layoutComposite(
        displays.filter((d) => images.has(d.id)),
        MAX_SHOT_WIDTH,
      )
      if (layout.tiles.length === 0) {
        this.forgetHeld(item)
        this.captureFailed(new Error('No display could be captured'))
        return
      }
      const blurred = this.blur()
      const shot = await this.deps.encode(images, { blur: blurred, layout })
      const id = this.deps.newId()
      const dir = join(this.deps.dataDir, SHOTS_DIR)
      const fullPath = join(dir, `${id}.webp`)
      const thumbPath = join(dir, `${id}-thumb.webp`)
      await this.fs.mkdir(dir, { recursive: true })
      files = [fullPath, thumbPath]
      await this.fs.writeFile(fullPath, shot.full)
      await this.fs.writeFile(thumbPath, shot.thumb)
      if (item.dropped) {
        await this.removeFiles(files)
        return
      }
      this.rememberShotDisplays(id, layout.tiles.length)
      item.op = {
        kind: 'screenshot',
        screenshotId: id,
        blockStart: iso(item.block),
        takenAt: iso(at),
        blurred,
        fullPath,
        thumbPath,
      }
      this.captureNoticeMuted = false
    } catch (e) {
      this.forgetHeld(item)
      await this.removeFiles(files)
      this.captureFailed(e)
    }
  }

  private captureFailed(e: unknown): void {
    this.log('Screen capture failed', e)
    if (!this.captureNoticeMuted) this.addNotice('capture_failed')
  }

  private async releaseHeld(): Promise<void> {
    const session = this.session
    if (!session) return
    const ready = this.held.filter((h) => h.op !== null && !h.dropped && this.decidedAt(h.takenAt))
    if (ready.length === 0) return
    this.held = this.held.filter((h) => !ready.includes(h))
    let queued = false
    for (const h of ready) {
      const op = h.op!
      if (this.deletedSlots.has(h.block)) {
        await this.removeFiles([op.fullPath, op.thumbPath])
        continue
      }
      try {
        await session.outbox.enqueue(op)
        queued = true
      } catch (e) {
        this.log('Could not queue a screenshot', e)
        await this.removeFiles([op.fullPath, op.thumbPath])
      }
    }
    if (queued) this.bg(this.pumpSync())
  }

  /** No idle decision, pending or still possible, can discard the instant `t`. */
  private decidedAt(t: number): boolean {
    if (this.prompt && this.prompt.idleSince <= t) return false
    if (this.sensing && this.quietSince < t) return false
    return true
  }

  private dropHeld(pred: (h: HeldShot) => boolean): void {
    const gone = this.held.filter(pred)
    this.held = this.held.filter((h) => !pred(h))
    for (const h of gone) {
      h.dropped = true
      if (h.op) this.bg(this.removeFiles([h.op.fullPath, h.op.thumbPath]))
    }
  }

  private forgetHeld(item: HeldShot): void {
    this.held = this.held.filter((h) => h !== item)
  }

  /** Best effort, retried while Windows holds a file; a leftover is deleted at the next launch (`sweepShots`). */
  private async removeFiles(paths: string[]): Promise<void> {
    await Promise.all(paths.map((p) => removeWithRetry(this.fs, p).catch(() => undefined)))
  }

  /**
   * At launch, before anything is captured: deletes the screenshot files in pending-shots/ that
   * no queued op refers to, in this outbox or a set-aside one (a crash while they waited for an
   * idle decision, a delete an antivirus refused). Real screen images never stay on the disk.
   */
  private async sweepShots(): Promise<void> {
    const dir = join(this.deps.dataDir, SHOTS_DIR)
    let names: string[]
    try {
      names = await this.fs.readdir(dir)
    } catch {
      return // no folder yet
    }
    const kept = new Set<string>()
    const keep = (ops: readonly { kind: string }[]) => {
      for (const o of ops as readonly NewOutboxOp[]) {
        if (o.kind === 'screenshot') kept.add(basename(o.fullPath).toLowerCase()).add(basename(o.thumbPath).toLowerCase())
      }
    }
    keep(this.session?.outbox.list() ?? [])
    try {
      for (const file of await this.setAsideFiles()) keep((await readOutboxFile(this.fs, join(this.deps.dataDir, file)))?.ops ?? [])
    } catch (e) {
      // A set-aside queue that can't be read now may still refer to some: keep everything.
      this.log('Could not read a set-aside queue; screenshot files were kept', e)
      return
    }
    const gone = names.filter((n) => !kept.has(n.toLowerCase()))
    await this.removeFiles(gone.map((n) => join(dir, n)))
  }

  /**
   * The person signs in again on this computer: the queues set aside for them when another
   * person signed in go back in front of their outbox, oldest first, in one write (an op already
   * there, after a crash between that write and the clean-up, isn't added twice), and their
   * files go. Only queues made for this server come back; one that can't be read now stays for
   * the next sign-in.
   */
  private async restoreSetAside(userId: string): Promise<void> {
    const session = this.session
    if (!session) return
    const prefix = setAsidePrefix(userId).toLowerCase()
    const files = (await this.setAsideFiles()).filter((n) => n.toLowerCase().startsWith(prefix))
    const ops: OutboxOp[] = []
    const accepted: string[] = []
    const restored: string[] = []
    for (const name of files) {
      const path = join(this.deps.dataDir, name)
      let queue: Awaited<ReturnType<typeof readOutboxFile>>
      try {
        queue = await readOutboxFile(this.fs, path)
      } catch (e) {
        this.log(`A queue set aside for this person can't be read now; it is kept: ${path}`, e)
        continue
      }
      if (!queue) continue
      const server = queue.raw['serverUrl']
      const here = parseServerUrl(this.server.url) ?? this.server.url
      if (typeof server === 'string' && parseServerUrl(server) !== here) {
        this.log(`A queue set aside for another server is kept: ${path}`)
        continue
      }
      ops.push(...queue.ops)
      accepted.push(...queue.acceptedEntryIds)
      restored.push(path)
    }
    if (restored.length === 0) return
    await session.outbox.edit(
      (current) => {
        const seen = new Set(current.map((o) => o.id))
        const front: NewOutboxOp[] = []
        for (const { nextAttemptAt: _due, ...op } of ops) {
          if (seen.has(op.id)) continue
          seen.add(op.id)
          front.push(op) // due at once again
        }
        return [...front, ...current]
      },
      { acceptedEntryIds: accepted },
    )
    for (const path of restored) await removeWithRetry(this.fs, path).catch((e: unknown) => this.log('Could not remove a restored queue', e))
  }

  /** The queues set aside for people who signed out here before another person signed in. */
  private async setAsideFiles(): Promise<string[]> {
    let names: string[]
    try {
      names = await this.fs.readdir(this.deps.dataDir)
    } catch {
      return []
    }
    return names.filter((n) => n.startsWith('outbox.prev-') && n.endsWith('.json')).sort()
  }

  /* ---------- screenshot deletion ---------- */

  private async slotOf(id: string): Promise<number | null> {
    let shot = this.screenshots.find((s) => sameId(s.id, id))
    if (!shot && this.summary) {
      const epoch = this.epoch
      try {
        const list = await this.net.listScreenshots(this.summary.data.today.workDay)
        if (epoch !== this.epoch) return null
        if (Array.isArray(list)) this.screenshots = list
        shot = this.screenshots.find((s) => sameId(s.id, id))
      } catch {
        // The DELETE decides; without the slot nothing local is cleaned beyond the timer.
      }
    }
    const at = shot ? Date.parse(shot.blockStart) : Number.NaN
    return Number.isFinite(at) ? at : null
  }

  private async applyDeletion(res: ScreenshotDeleteResponse, slot: number | null): Promise<void> {
    const session = this.session!
    const { timer, outbox } = session
    const cur = timer.state()
    if (slot !== null) this.dropHeld((h) => h.block === slot)
    const runningId = typeof res.runningEntryId === 'string' ? res.runningEntryId : null
    const entries = Array.isArray(res.entries) ? res.entries : []
    let adopted: EntryDto | null = null
    if (cur.status === 'running') {
      if (runningId === null) {
        await timer.reconcile()
      } else {
        const dto = entries.find((e) => sameId(e.id, runningId)) ?? null
        // A new id (split) or the same id with a new start (trim): the timer follows the server.
        if (dto || !sameId(runningId, cur.entryId)) {
          adopted = dto ?? (await this.net.running()).entry
          // The cut entry as stored now: its tail starts 10 minutes after it ends.
          const staleEntry = entries.find((e) => sameId(e.id, cur.entryId)) ?? null
          await timer.onSyncEvent({ type: 'running_adopted', staleEntryId: cur.entryId, entry: adopted, staleEntry })
          const after = timer.state()
          if (adopted && after.status === 'running' && sameId(after.entryId, adopted.id) && !sameId(adopted.id, cur.entryId)) {
            this.relabelFrom(cur.entryId, adopted.id, slot === null ? Date.parse(adopted.startedAt) : slot + BLOCK_MS)
          }
        }
      }
    }
    // Anything queued since the drain follows the change: the slot's items go, later blocks move to the new entry.
    const oldId = cur.status === 'running' ? cur.entryId : null
    const newId = adopted && oldId && !sameId(adopted.id, oldId) ? adopted.id : null
    const slotIso = slot === null ? null : iso(slot)
    const inSlot = (blockStart: string) => slotIso !== null && Date.parse(blockStart) === slot
    const touches = outbox.list().some(
      (o) =>
        (o.kind === 'screenshot' && inSlot(o.blockStart)) ||
        (o.kind === 'blocks' && o.blocks.some((b) => inSlot(b.blockStart) || (newId !== null && sameId(b.entryId, oldId!)))),
    )
    if (!touches) return
    const removed: string[] = []
    await outbox.edit((ops) =>
      ops.flatMap((o): NewOutboxOp[] => {
        if (o.kind === 'screenshot' && inSlot(o.blockStart)) {
          removed.push(o.fullPath, o.thumbPath)
          return []
        }
        if (o.kind !== 'blocks') return [o]
        const blocks = o.blocks
          .filter((b) => !inSlot(b.blockStart))
          .map((b) =>
            newId !== null && sameId(b.entryId, oldId!) && slot !== null && Date.parse(b.blockStart) >= slot + BLOCK_MS
              ? { ...b, entryId: newId }
              : b,
          )
        return blocks.length > 0 ? [{ ...o, blocks }] : []
      }),
    )
    await this.removeFiles(removed)
  }

  private deleteFailure(e: unknown, epoch: number): BridgeResult {
    // An answer to the previous session acts on nothing.
    if (epoch !== this.epoch) return this.failure('auth.generic', 'generic')
    if (e instanceof QuartNetworkError) return this.failure('desktop.error.deleteOffline', 'offline')
    if (e instanceof QuartApiError) {
      if (e.status === 401) {
        this.bg(this.onSignedOutByServer(epoch))
        return this.failure('desktop.notice.signedOut.body', 'generic')
      }
      if (e.code === 'screenshot_block_open') return this.failure('desktop.error.deleteBlockOpen', 'block_open')
      if (e.code === 'screenshot_locked') return this.failure('desktop.error.deleteLocked', 'locked')
      if (e.status === 404) {
        // Maybe this device's own earlier DELETE whose answer was lost: adopt the server's timer (api.ts).
        this.bg(this.adoptServerRunning(epoch))
        return this.failure('desktop.error.deleteNotFound', 'not_found')
      }
    }
    this.log('Screenshot deletion failed', e)
    return this.failure('auth.generic', 'generic')
  }

  private async adoptServerRunning(epoch: number): Promise<void> {
    const session = this.session
    const cur = session?.timer.state()
    if (!session || cur?.status !== 'running') return
    const { entry } = await this.net.running()
    if (epoch !== this.epoch) return
    if (entry === null || entry === undefined) {
      await session.timer.reconcile()
      return
    }
    // The earlier DELETE cut the running entry: its stored end tells its tail from another machine's timer.
    const staleEntry = await this.net.getEntry(cur.entryId).catch(() => null)
    if (epoch !== this.epoch) return
    await session.timer.onSyncEvent({ type: 'running_adopted', staleEntryId: cur.entryId, entry, staleEntry })
  }

  /* ---------- sync ---------- */

  /** Settles queued ops while the engine makes progress (at most MAX_OPS_PER_PUMP per round); one run at a time. */
  private pumpSync(): Promise<void> {
    if (!this.signedIn || !this.session || this.disposed) return Promise.resolve()
    if (this.pumping) {
      this.pumpAgain = true
      return this.pumping
    }
    const run = async (): Promise<void> => {
      // Never settles synchronously, so `this.pumping` is assigned before the `finally` runs.
      await Promise.resolve()
      try {
        do {
          this.pumpAgain = false
          for (let i = 0; i < MAX_OPS_PER_PUMP; i++) {
            const session = this.session
            if (!this.signedIn || !session || this.disposed) return
            const epoch = this.epoch
            let result: TickResult
            try {
              result = await session.engine.tick()
            } catch (e) {
              this.log('Sync failed', e)
              result = 'backoff'
            }
            await this.applySyncEvents(epoch)
            if (result !== 'progress') break
          }
        } while (this.pumpAgain)
      } finally {
        if (this.pumping === pump) this.pumping = null
        this.markSynced()
        this.emitView()
      }
    }
    const pump = run()
    this.pumping = pump
    return pump
  }

  private async drain(ms: number): Promise<void> {
    this.session?.engine.wake()
    await this.race(this.pumpSync(), ms)
  }

  /**
   * Applies what one sync tick reported. Timer events go to the timer as one batch (the
   * transient "stopped" between them is never acted on); the rest run after, outside the pump.
   * A sign-out or read-only answer to a tick sent under a previous session (`epoch`) is ignored.
   */
  private async applySyncEvents(epoch: number): Promise<void> {
    const events = this.syncEvents.splice(0)
    if (events.length === 0) return
    const timer = this.session?.timer
    if (timer) {
      const batch = (async () => {
        this.batching++
        try {
          await Promise.all(
            events
              .filter((e) => e.type === 'entry_reconciled' || e.type === 'running_adopted')
              .map((e) => timer.onSyncEvent(e).catch((err: unknown) => this.log('The timer could not apply a sync event', err))),
          )
        } finally {
          this.batching--
        }
        if (this.dirty && this.batching === 0) {
          this.dirty = false
          this.applyState()
        }
      })()
      // A stop, a discard or a "discard and continue" waits for it (`timerAfterBatch`).
      this.batchRun = batch
      try {
        await batch
      } finally {
        if (this.batchRun === batch) this.batchRun = null
      }
    }
    const current = epoch === this.epoch
    for (const e of events) {
      if (e.type === 'dropped') this.addNotice('dropped', e.count)
      else if (e.type === 'company_read_only' && current) this.bg(this.onReadOnly())
      else if (e.type === 'signed_out' && current) this.bg(this.onSignedOutByServer(epoch))
    }
    this.emitView()
  }

  /**
   * The company can't track any more: read-only, or suspended by the seller (whose writes the
   * server also refuses as `company_read_only`; `/me` tells the two apart). Stops the timer.
   */
  private async onReadOnly(): Promise<void> {
    if (!this.signedIn) return
    this.readOnly = true
    this.showCompanyNotice(companyNotice(this.cache.me))
    this.stoppingForStatus = true
    try {
      await this.stopTimer()
    } finally {
      this.stoppingForStatus = false
    }
    this.emitView()
  }

  /** One company notice at a time: read-only or suspended. */
  private showCompanyNotice(kind: NoticeKind): void {
    this.removeNotice(...(['company_read_only', 'company_suspended'] as const).filter((k) => k !== kind))
    this.addNotice(kind)
  }

  /** The server closed the session `epoch` (a 401). Never the next one: a late 401 is for the old token. */
  private async onSignedOutByServer(epoch: number): Promise<void> {
    if (!this.signedIn || epoch !== this.epoch) return
    this.addNotice('signed_out')
    await this.account('signOut', async () => {
      // A sign-out or sign-in in between already ended that session.
      if (this.signedIn && epoch === this.epoch) await this.endSession(false)
    })
  }

  /**
   * 401 anywhere signs out; 403 company_read_only stops; offline is expected; the rest is logged.
   * An error answered to a previous session (`epoch`) acts on nothing.
   */
  private onRequestError(e: unknown, what: string, epoch: number): void {
    if (epoch !== this.epoch) return
    if (e instanceof QuartApiError && e.status === 401) this.bg(this.onSignedOutByServer(epoch))
    else if (e instanceof QuartApiError && e.status === 403 && (e.code === 'company_read_only' || e.code === 'company_suspended')) {
      this.bg(this.onReadOnly())
    }
    else if (!(e instanceof QuartNetworkError)) this.log(what, e)
  }

  private setOnline(reached: boolean): void {
    if (reached === this.online) return
    this.online = reached
    if (reached && this.signedIn && this.session) {
      // The network is back: retry at once and check the timer against the server.
      this.session.engine.wake()
      this.bg(this.pumpSync())
      this.bg(this.session.timer.reconcile())
    }
    this.emitView()
  }

  /* ---------- account and settings ---------- */

  private async refreshMe(): Promise<void> {
    if (!this.signedIn) return
    const epoch = this.epoch
    try {
      const me = await this.net.me()
      // The previous person's projects and settings never reach the next one.
      if (epoch !== this.epoch || !this.signedIn || !me || typeof me !== 'object' || !me.company) return
      this.cache = { ...this.cache, me }
      this.saveCache()
      this.applyMe(me)
      if (isReadOnly(me)) await this.onReadOnly()
    } catch (e) {
      this.onRequestError(e, 'Settings refresh failed', epoch)
    }
  }

  private applyMe(me: MeResponse): void {
    this.latest = me.company.tracking
    if (this.activeBlock === null) {
      this.active = me.company.tracking
      this.idle.setIdleMinutes(this.active.idleMinutes)
    }
    if (this.readOnly && !isReadOnly(me)) {
      this.readOnly = false
      this.removeNotice('company_read_only', 'company_suspended')
      this.session?.engine.resume()
      this.session?.engine.wake()
      this.bg(this.pumpSync())
    } else if (this.readOnly) {
      // Read-only became suspended, or the other way round.
      this.showCompanyNotice(companyNotice(me))
    }
    this.emitView()
  }

  private async refreshSummary(): Promise<void> {
    if (!this.signedIn) return
    const epoch = this.epoch
    // The previous person's totals and screenshots (whose thumbnails `shotThumb` would fetch)
    // never reach the next one.
    const current = () => epoch === this.epoch && this.signedIn
    try {
      const data = await this.net.ownSummary()
      if (!current()) return
      const at = this.nowMs()
      this.summary = { data, at }
      // Runs over before this summary are in it now.
      this.runs = this.runs.filter((r) => r.until === null || r.until > at)
      const list = await this.net.listScreenshots(data.today.workDay)
      if (current() && Array.isArray(list)) this.screenshots = list
    } catch (e) {
      this.onRequestError(e, 'Summary refresh failed', epoch)
    }
    this.emitView()
  }

  /* ---------- view helpers ---------- */

  private locale(): Locale {
    const { locale, localeFor, userId } = this.cache
    // Signed in, only the person's own choice counts; signed out, the last choice made here.
    const mine = locale !== null && (!this.signedIn || localeFor === null || (userId !== null && sameId(localeFor, userId)))
    return (mine ? locale : null) ?? this.cache.me?.user.locale ?? this.deps.systemLocale
  }

  private text(key: MessageKey, vars?: Record<string, string | number>): string {
    return t(this.locale(), key, vars)
  }

  private failure(key: MessageKey, code: BridgeErrorCode): BridgeResult {
    return { ok: false, error: this.text(key), code }
  }

  private sellerContact(): string {
    return this.deps.sellerContact?.trim() || DEFAULT_SELLER_CONTACT
  }

  /** How many displays went into a screenshot this device took (the most recent ones only). */
  private rememberShotDisplays(id: string, displays: number): void {
    this.shotDisplays.set(id.toLowerCase(), displays)
    for (const key of this.shotDisplays.keys()) {
      if (this.shotDisplays.size <= MAX_REMEMBERED_SHOTS) break
      this.shotDisplays.delete(key)
    }
  }

  private lastShotDisplays(shot: ScreenshotDto | null): number | null {
    return shot ? (this.shotDisplays.get(shot.id.toLowerCase()) ?? null) : null
  }

  /** The server answered: with nothing left to send, the device is in sync as of now. */
  private onReached(): void {
    const now = this.nowMs()
    this.reachedAt = now
    if (this.signedIn && this.session?.outbox.size() === 0) this.lastSyncAt = now
  }

  /** After a pump: the queue is empty, so it was in sync at the last answer. */
  private markSynced(): void {
    if (!this.signedIn || !this.online || this.reachedAt === null || this.session?.outbox.size() !== 0) return
    if (this.lastSyncAt === null || this.lastSyncAt < this.reachedAt) this.lastSyncAt = this.reachedAt
  }

  /**
   * Time the timer ran since the summary was fetched (the summary is a minute old at most): the
   * runs' part after it, whatever entry they were on, a run that just stopped included.
   */
  private liveSeconds(now: number, timer: TimerState): number {
    if (!this.signedIn || !this.summary) return 0
    const at = this.summary.at
    const runs =
      this.runs.length > 0 || timer.status !== 'running' ? this.runs : [{ since: Date.parse(timer.startedAt), until: null }]
    let ms = 0
    for (const r of runs) {
      const to = Math.min(r.until ?? now, now)
      const from = Math.max(r.since, at)
      if (to > from) ms += to - from
    }
    return Math.floor(ms / 1000)
  }

  /** Seconds with input over tracked seconds, last 10 minutes, this device; null when nothing was tracked. */
  private recentActivity(now: number): number | null {
    const from = now - BLOCK_MS
    let trackedMs = 0
    for (const s of this.segments) {
      const lo = Math.max(s.from, from)
      const hi = Math.min(s.to ?? now, now)
      if (hi > lo) trackedMs += hi - lo
    }
    const tracked = Math.floor(trackedMs / 1000)
    if (tracked <= 0) return null
    let active = 0
    for (const s of this.recentInput) if (s * 1000 >= from && s * 1000 < now) active++
    return Math.min(1, active / tracked)
  }

  /** A notice as the window shows it: a title and one sentence, in the view's language. */
  private noticeView(n: StoredNotice, locale: Locale): AppNotice {
    const text = (key: MessageKey, vars?: Record<string, string | number>) => t(locale, key, vars)
    const plain = (key: 'companyReadOnly' | 'signedOut' | 'stopRejected' | 'outboxCorrupt' | 'captureFailed' | 'accountBusy') => ({
      title: text(`desktop.notice.${key}.title`),
      text: text(`desktop.notice.${key}.body`),
    })
    const base = { id: n.id, kind: n.kind }
    switch (n.kind) {
      case 'other_device':
        return {
          ...base,
          title: text('desktop.notice.otherDevice.title'),
          text: text(n.otherDevice === 'elsewhere' ? 'desktop.notice.otherDevice.elsewhere' : 'desktop.notice.otherDevice.body'),
        }
      case 'company_read_only':
        return { ...base, ...plain('companyReadOnly') }
      case 'company_suspended':
        return {
          ...base,
          title: text('desktop.notice.companySuspended.title'),
          text: text('company.suspended', { email: this.sellerContact() }),
        }
      case 'signed_out':
        return { ...base, ...plain('signedOut') }
      case 'account_incomplete':
        return {
          ...base,
          title: text('auth.finish.title'),
          text: text('desktop.notice.accountIncomplete.body'),
          action: text('desktop.notice.accountIncomplete.action'),
        }
      case 'dropped': {
        const form = n.count === 1 ? 'one' : 'many'
        return {
          ...base,
          title: text(`desktop.notice.dropped.title.${form}`, { count: n.count }),
          text: text(`desktop.notice.dropped.body.${form}`),
        }
      }
      case 'stop_rejected':
        return { ...base, ...plain('stopRejected') }
      case 'outbox_corrupt':
        return { ...base, ...plain('outboxCorrupt') }
      case 'capture_failed':
        return { ...base, ...plain('captureFailed') }
      case 'account_busy':
        return { ...base, ...plain('accountBusy') }
      case 'mac_permissions':
        return {
          ...base,
          title: text('desktop.notice.macPermissions.title'),
          text: text(
            this.macMissing.length > 1
              ? 'desktop.notice.macPermissions.both'
              : this.macMissing[0] === 'input'
                ? 'desktop.notice.macPermissions.input'
                : 'desktop.notice.macPermissions.screen',
          ),
          action: text('desktop.notice.openSettings'),
        }
      default:
        // Sync events the tracker applies itself never become notices.
        return { ...base, title: '', text: '' }
    }
  }

  private addNotice(kind: NoticeKind, count = 1): void {
    const existing = this.notices.find((n) => n.kind === kind)
    if (existing) {
      if (kind === 'dropped') existing.count += count
    } else this.notices.push({ id: kind, kind, count })
    this.emitView()
  }

  /** "Stopped here" is the more specific news: it replaces an "elsewhere" notice, never the reverse. */
  private showOtherDevice(which: OtherDevice): void {
    const existing = this.notices.find((n) => n.kind === 'other_device')
    if (existing) {
      if (which === 'stopped_here' && existing.otherDevice !== which) {
        existing.otherDevice = which
        this.emitView()
      }
      return
    }
    this.notices.push({ id: 'other_device', kind: 'other_device', count: 1, otherDevice: which })
    this.emitView()
  }

  private removeNotice(...kinds: NoticeKind[]): void {
    const before = this.notices.length
    this.notices = this.notices.filter((n) => !kinds.includes(n.kind))
    if (this.notices.length !== before) this.emitView()
  }

  private emitView(): void {
    if (this.viewQueued || this.disposed || this.viewListeners.size === 0) return
    this.viewQueued = true
    queueMicrotask(() => {
      this.viewQueued = false
      if (this.disposed) return
      const v = this.view()
      for (const fn of [...this.viewListeners]) {
        try {
          fn(v)
        } catch (e) {
          this.log('A view listener failed', e)
        }
      }
    })
  }

  /* ---------- plumbing ---------- */

  private nowMs(): number {
    return this.deps.clock.now().getTime()
  }

  private bg(p: Promise<unknown>): void {
    const tracked = p.catch((e: unknown) => this.log('Background task failed', e))
    this.tasks.add(tracked)
    void tracked.finally(() => this.tasks.delete(tracked))
  }

  /**
   * Sign-in and sign-out run one at a time, never while a start or switch is being written.
   * A call of the same kind as the one in flight joins it (two sign-ins run once).
   */
  private account<T>(kind: 'signIn' | 'signOut', fn: () => Promise<T>): Promise<T> {
    const current = this.accountOp
    if (current?.kind === kind) return current.done as Promise<T>
    const before = [current?.done, ...this.timerOps].filter((p): p is Promise<unknown> => p !== undefined)
    const done = Promise.allSettled(before).then(fn)
    const op = { kind, done }
    this.accountOp = op
    const clear = () => {
      if (this.accountOp === op) this.accountOp = null
    }
    done.then(clear, clear)
    return done
  }

  /** Waits for the writes in flight (block flushes, the pump, the session cache), not for every background task. */
  private async quiesce(): Promise<void> {
    await Promise.allSettled([this.settleChain, this.pumping ?? Promise.resolve(), this.cacheWrite])
  }

  /** Waits for `p`, at most `ms`. */
  private async race(p: Promise<unknown>, ms: number): Promise<void> {
    let cancel: () => void = () => undefined
    const timeout = new Promise<void>((resolve) => {
      cancel = this.deps.scheduleEvery(ms, () => resolve())
    })
    try {
      await Promise.race([p, timeout])
    } finally {
      cancel()
    }
  }

  private async loadCache(): Promise<SessionCache> {
    try {
      return parseCache(JSON.parse(await this.fs.readFile(join(this.deps.dataDir, SESSION_FILE), 'utf8')))
    } catch {
      return { ...EMPTY_CACHE }
    }
  }

  /**
   * Reads the saved server address; a missing, unreadable or no longer valid one means the
   * default, and so does any in a build without "Avancé".
   */
  private async loadConfig(): Promise<void> {
    if (!this.deps.customServer) return
    let saved: unknown
    try {
      saved = JSON.parse(await this.fs.readFile(join(this.deps.dataDir, CONFIG_FILE), 'utf8'))
    } catch {
      return
    }
    const url = isRecord(saved) && isStr(saved.serverUrl) ? parseServerUrl(saved.serverUrl) : null
    this.server.set(url)
  }

  private async saveConfig(): Promise<void> {
    const text = JSON.stringify({ version: 1, serverUrl: this.server.isDefault ? null : this.server.url })
    await writeAtomic(this.fs, join(this.deps.dataDir, CONFIG_FILE), text)
  }

  /** Writes the cache atomically, one write at a time, latest state last. */
  private saveCache(): void {
    const file = join(this.deps.dataDir, SESSION_FILE)
    const text = JSON.stringify({ version: 1, ...this.cache })
    this.cacheWrite = this.cacheWrite
      .then(() => writeAtomic(this.fs, file, text))
      .catch((e: unknown) => this.log('Could not save the session', e))
    this.bg(this.cacheWrite)
  }
}

/**
 * Maps every bridge command onto the tracker (the lifecycle `start()` is not one), except the
 * window's own controls, which the main process gives.
 */
export function trackerBridge(
  tracker: Tracker,
  win: Pick<BridgeHandlers, 'windowControl'> = { windowControl: async () => undefined },
): BridgeHandlers {
  return {
    getView: () => tracker.getView(),
    signIn: () => tracker.signIn(),
    signOut: () => tracker.signOut(),
    start: (projectId, taskId) => tracker.startTimer(projectId, taskId),
    stop: () => tracker.stop(),
    switchTo: (projectId, taskId) => tracker.switchTo(projectId, taskId),
    resolveIdle: (choice) => tracker.resolveIdle(choice),
    deleteScreenshot: (id) => tracker.deleteScreenshot(id),
    setLocale: (locale) => tracker.setLocale(locale),
    dismissNotice: (id) => tracker.dismissNotice(id),
    runNoticeAction: (id) => tracker.runNoticeAction(id),
    setServerUrl: (url) => tracker.setServerUrl(url),
    shotThumb: (id) => tracker.shotThumb(id),
    openWebDashboard: () => tracker.openWebDashboard(),
    windowControl: (action) => win.windowControl(action),
  }
}

const CLIENT_METHODS = [
  'deviceExchange',
  'me',
  'ownSummary',
  'listScreenshots',
  'deleteScreenshot',
  'heartbeat',
  'upsertEntry',
  'getEntry',
  'running',
  'uploadBlocks',
  'requestScreenshotUpload',
  'putObject',
  'registerScreenshot',
] as const satisfies ReadonlyArray<keyof TrackerClient>
type MissingMethod = Exclude<keyof TrackerClient, (typeof CLIENT_METHODS)[number]>
const everyMethodWatched: MissingMethod extends never ? true : never = true
void everyMethodWatched

/** The client, reporting whether each call reached the server (an API answer) or not (offline). */
function watchReachability(client: TrackerClient, onReach: (reached: boolean) => void): TrackerClient {
  const out: Record<string, unknown> = {}
  for (const name of CLIENT_METHODS) {
    const fn = client[name] as (...args: unknown[]) => Promise<unknown>
    out[name] = async (...args: unknown[]) => {
      try {
        const result = await fn.apply(client, args)
        onReach(true)
        return result
      } catch (e) {
        if (e instanceof QuartNetworkError) onReach(false)
        else if (e instanceof QuartApiError) onReach(true)
        throw e
      }
    }
  }
  return out as unknown as TrackerClient
}

/** `outbox.prev-<user id>-`: the start of the name of a queue set aside for that person. */
function setAsidePrefix(userId: string): string {
  return `outbox.prev-${userId.replace(/[^\w-]/g, '_')}-`
}

function withoutTitles(block: BlockUpload): BlockUpload {
  return { ...block, apps: block.apps.map(({ title: _title, ...app }) => app) }
}

function latestShot(list: readonly ScreenshotDto[]): ScreenshotDto | null {
  let best: ScreenshotDto | null = null
  for (const s of list) if (!best || Date.parse(s.takenAt) > Date.parse(best.takenAt)) best = s
  return best
}

async function writeAtomic(fs: OutboxFs, file: string, text: string): Promise<void> {
  const tmp = `${file}.tmp`
  await fs.mkdir(dirname(file), { recursive: true })
  try {
    await fs.writeFile(tmp, text, { encoding: 'utf8', flush: true })
    await renameWithRetry(fs, tmp, file)
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw e
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'

function isMe(v: unknown): v is MeResponse {
  if (!isRecord(v) || !isRecord(v.user) || !isRecord(v.company) || !Array.isArray(v.projects)) return false
  const { user, company } = v
  const tr = company.tracking
  return (
    isStr(user.id) &&
    isStr(user.name) &&
    isStr(user.email) &&
    (user.locale === 'fr' || user.locale === 'en') &&
    isStr(company.name) &&
    isStr(company.status) &&
    isRecord(tr) &&
    [0, 1, 2, 3].includes(tr.screenshotsPer10Min as number) &&
    typeof tr.blurScreenshots === 'boolean' &&
    typeof tr.idleMinutes === 'number' &&
    typeof tr.trackWindowTitles === 'boolean' &&
    v.projects.every((p) => isRecord(p) && isStr(p.id) && isStr(p.name) && Array.isArray(p.tasks))
  )
}

const isInstant = (v: unknown): v is string => isStr(v) && !Number.isNaN(Date.parse(v))

function parseCache(v: unknown): SessionCache {
  if (!isRecord(v)) return { ...EMPTY_CACHE }
  const sel = v.lastSelection
  const stop = v.lastStop
  return {
    userId: isStr(v.userId) ? v.userId : null,
    me: isMe(v.me) ? v.me : null,
    // An older app saved the language without who chose it: it may be anyone's, so it goes.
    locale: (v.locale === 'fr' || v.locale === 'en') && 'localeFor' in v ? v.locale : null,
    localeFor: isStr(v.localeFor) ? v.localeFor : null,
    lastAliveAt: isInstant(v.lastAliveAt) ? v.lastAliveAt : null,
    lastSelection:
      isRecord(sel) && isStr(sel.projectId) && (sel.taskId === null || isStr(sel.taskId))
        ? { projectId: sel.projectId, taskId: sel.taskId }
        : null,
    lastStop: isRecord(stop) && isInstant(stop.at) ? { at: stop.at, byStatus: stop.byStatus === true } : null,
  }
}
