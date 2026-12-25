/**
 * What the window shows and what it can ask for. The types are those of `crates/core/src/bridge.rs`
 * (sent as JSON); the commands are those of `app/src/commands.rs`, which checks every argument
 * again. The window can call nothing else (`app/capabilities/main.json`).
 */
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { Locale, MeResponse, Platform, ScreenshotDto, TrackingProject, TrackingSettings } from '@quart/shared'

/** What a notice is about. */
export type NoticeKind =
  | 'other_device'
  | 'stop_rejected'
  | 'outbox_corrupt'
  | 'capture_failed'
  | 'account_busy'
  | 'mac_permissions'
  | 'company_read_only'
  | 'company_suspended'
  | 'signed_out'
  | 'dropped'

export interface AppNotice {
  id: string
  kind: NoticeKind
  /** Already translated into the view's locale: the bold first line. */
  title: string
  /** Already translated: the one-sentence body. */
  text: string
  /** Already translated label of the notice's button, when it has one (e.g. "Open settings"). */
  action?: string
}

/** Why a command failed, for the window to pick the right message style. */
export type BridgeErrorCode =
  /** The person gave up the sign-in: nothing to say. */
  | 'cancelled'
  | 'unauthorized'
  | 'offline'
  | 'suspended'
  | 'signed_in'
  | 'changes_waiting'
  | 'invalid_url'
  | 'sync_pending'
  | 'block_open'
  | 'locked'
  | 'not_found'
  | 'generic'

export type BridgeResult = { ok: true } | { ok: false; error: string; code?: BridgeErrorCode }

/** What this device is tracking (`crates/core/src/timer_state.rs`), as far as the window reads it. */
export type TimerState =
  | { status: 'stopped' }
  | { status: 'running'; entryId: string; projectId: string; taskId: string | null; startedAt: string }

export type IdleResolution = 'keep' | 'discard_continue' | 'discard_stop'

export interface AppView {
  signedIn: boolean
  /** The sign-in page is open in the person's browser and the app waits for it. */
  browserSignIn: boolean
  /** The language the app uses: the person's choice in the app, else their account's, else the system's. */
  locale: Locale
  platform: Platform
  /** `locale` is the same as the view's `locale`. */
  user: { name: string; email: string; locale: Locale } | null
  company: { name: string; status: MeResponse['company']['status']; tracking: TrackingSettings } | null
  projects: TrackingProject[]
  timer: TimerState
  /** `activity` is the share of tracked seconds with input over the last 10 minutes (0–1), from this device. */
  today: { workedSeconds: number; activity: number | null }
  week: { workedSeconds: number }
  lastShot: ScreenshotDto | null
  /** How many displays the last screenshot shows, when this device took it; null when unknown. */
  lastShotDisplays: number | null
  idlePrompt: { idleSince: string } | null
  notices: AppNotice[]
  online: boolean
  /** Changes waiting in the outbox. */
  pending: number
  /** The last time the server was reached with nothing left to send; null while signed out. */
  lastSyncAt: string | null
  /** False when Windows can't encrypt the session: the device key lives in memory only. */
  persistentSession: boolean
  /** The Quart server this app talks to, and the build's default (`QUART_API_URL`). */
  serverUrl: string
  defaultServerUrl: string
  /** When this device's timer last stopped, and whether a company status change stopped it. */
  lastStoppedAt: string | null
  lastStopByStatus: boolean
  /** The project and task the timer ran on last (the tray's "Start: …"). */
  lastSelection: { projectId: string; taskId: string | null } | null
  /** The seller's contact address, named in the suspended-company message. */
  sellerContact: string
}

export type WindowAction = 'minimize' | 'close'

export interface QuartBridge {
  getView(): Promise<AppView>
  /** Called with every new view; returns the unsubscribe function. Call it before `getView`. */
  onView(cb: (v: AppView) => void): () => void
  /**
   * Opens the sign-in in the person's browser (this window never sees credentials, a code or a key)
   * and resolves once it is over: signed in, or why not.
   */
  signIn(): Promise<BridgeResult>
  /** Gives up the sign-in waiting for the browser. */
  cancelSignIn(): Promise<void>
  /** Opens the sign-in page again. */
  reopenSignIn(): Promise<void>
  signOut(): Promise<void>
  start(projectId: string, taskId: string | null): Promise<void>
  stop(): Promise<void>
  switchTo(projectId: string, taskId: string | null): Promise<void>
  resolveIdle(choice: IdleResolution): Promise<void>
  deleteScreenshot(id: string): Promise<BridgeResult>
  setLocale(l: Locale): Promise<void>
  dismissNotice(id: string): Promise<void>
  /** Runs the notice's button (e.g. opens the macOS permission pane). */
  runNoticeAction(id: string): Promise<void>
  /** Sets the server address while signed out (development builds only); null goes back to the default. */
  setServerUrl(url: string | null): Promise<BridgeResult>
  /** The thumbnail of one of the person's screenshots as a data: URL, or null. */
  shotThumb(id: string): Promise<string | null>
  /** Opens the web dashboard of the current server in the default browser. */
  openWebDashboard(): Promise<void>
  /** The frameless window's own controls: minimize, or close to the tray. */
  windowControl(action: WindowAction): Promise<void>
}

/** Every bridge method but `onView` is one command. */
export type BridgeCommand = Exclude<keyof QuartBridge, 'onView'>

export const BRIDGE_COMMANDS = [
  'getView',
  'signIn',
  'cancelSignIn',
  'reopenSignIn',
  'signOut',
  'start',
  'stop',
  'switchTo',
  'resolveIdle',
  'deleteScreenshot',
  'setLocale',
  'dismissNotice',
  'runNoticeAction',
  'setServerUrl',
  'shotThumb',
  'openWebDashboard',
  'windowControl',
] as const satisfies readonly BridgeCommand[]

// Compile-time check: the list above names every command.
type Missing = Exclude<BridgeCommand, (typeof BRIDGE_COMMANDS)[number]>
const everyCommandListed: Missing extends never ? true : never = true
void everyCommandListed

/** The name of a command in Rust: `getView` is `get_view`. */
export const commandName = (command: BridgeCommand): string => command.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)

/** The one event the app sends to the window. */
export const VIEW_EVENT = 'quart:view'

/** The arguments travel as one list, so a missing or an extra one is refused. */
const call = <T = never>(command: BridgeCommand, ...args: unknown[]): Promise<T> => invoke<T>(commandName(command), { args })

/** Set once the app was asked to send its views: a view asked for earlier could miss a change. */
let listening: Promise<unknown> = Promise.resolve()

export const appBridge: QuartBridge = {
  getView: async () => {
    await listening
    return call('getView')
  },
  onView: (cb) => {
    const started = listen<AppView>(VIEW_EVENT, (event) => cb(event.payload))
    listening = started
    return () => {
      // Never listened: nothing to undo (`getView` has said why).
      started.then(
        (unlisten) => unlisten(),
        () => undefined,
      )
    }
  },
  signIn: () => call('signIn'),
  cancelSignIn: () => call('cancelSignIn'),
  reopenSignIn: () => call('reopenSignIn'),
  signOut: () => call('signOut'),
  start: (projectId, taskId) => call('start', projectId, taskId),
  stop: () => call('stop'),
  switchTo: (projectId, taskId) => call('switchTo', projectId, taskId),
  resolveIdle: (choice) => call('resolveIdle', choice),
  deleteScreenshot: (id) => call('deleteScreenshot', id),
  setLocale: (locale) => call('setLocale', locale),
  dismissNotice: (id) => call('dismissNotice', id),
  runNoticeAction: (id) => call('runNoticeAction', id),
  setServerUrl: (url) => call('setServerUrl', url),
  shotThumb: (id) => call('shotThumb', id),
  openWebDashboard: () => call('openWebDashboard'),
  windowControl: (action) => call('windowControl', action),
}
