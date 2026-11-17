/**
 * The typed bridge between the main process and the renderer, exposed as `window.quart` by the
 * preload. Types only, plus the channel names: the sandboxed preload imports this file, so it
 * must never pull in a Node or Electron module at runtime.
 */
import type { Locale, MeResponse, Platform, ScreenshotDto, TrackingProject, TrackingSettings } from '@quart/shared'
import type { SyncEvent } from '../main/sync/sync-engine'
import type { IdleResolution } from '../main/tracking/idle'
import type { TimerState } from '../main/tracking/timer'

/**
 * What a notice is about. The sync events and `other_device` come from the device-API
 * contract; the rest are local: a stop the server keeps refusing, an unreadable outbox moved
 * aside, a screenshot that could not be captured, a start refused during a sign-in or sign-out,
 * missing macOS permissions, a company the seller suspended, and a Clerk account with no company
 * yet (after a sign-in; its button opens the web app's /finish).
 */
export type NoticeKind =
  | SyncEvent['type']
  | 'other_device'
  | 'stop_rejected'
  | 'outbox_corrupt'
  | 'capture_failed'
  | 'account_busy'
  | 'mac_permissions'
  | 'company_suspended'
  | 'account_incomplete'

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

/**
 * Why a command failed, for the renderer to pick the right message style. The sign-in's own:
 * `cancelled` (the sign-in was closed: nothing to say), and the device exchange's refusals
 * (`unauthorized`, `account_incomplete`, `account_deactivated`, `seller_account`,
 * `clerk_unavailable`; a suspended company is `suspended`).
 */
export type BridgeErrorCode =
  | 'cancelled'
  | 'unauthorized'
  | 'account_incomplete'
  | 'account_deactivated'
  | 'seller_account'
  | 'clerk_unavailable'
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

export interface AppView {
  signedIn: boolean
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
  /** How many displays the last screenshot composites, when this device took it; null when unknown. */
  lastShotDisplays: number | null
  idlePrompt: { idleSince: string } | null
  notices: AppNotice[]
  online: boolean
  /** Changes waiting in the outbox. */
  pending: number
  /** The last time the server was reached with nothing left to send; null while signed out. */
  lastSyncAt: string | null
  /** False when the OS can't encrypt the session: the token lives in memory only. */
  persistentSession: boolean
  /** The Quart server this app talks to, and the build's default (`QUART_API_URL`). */
  serverUrl: string
  defaultServerUrl: string
  /** When this device's timer last stopped, and whether a company status change stopped it. */
  lastStoppedAt: string | null
  lastStopByStatus: boolean
  /** The project and task the timer ran on last (the tray's "Start: …"). */
  lastSelection: { projectId: string; taskId: string | null } | null
  /** The e-mail of the last person signed in here (for the sign-in window to fill in, Plan 3C 6b). */
  lastEmail: string | null
  /** The seller's contact address, named in the suspended-company message. */
  sellerContact: string
}

export type WindowAction = 'minimize' | 'close'

export interface QuartBridge {
  getView(): Promise<AppView>
  /** Called with every new view; returns the unsubscribe function. */
  onView(cb: (v: AppView) => void): () => void
  /**
   * Starts the sign-in (Clerk's, in its own window: the timer window never sees credentials or a
   * token) and resolves once it is over: signed in, or why not.
   */
  signIn(): Promise<BridgeResult>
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
  /** The thumbnail of one of the person's screenshots as a data: URL (fetched by the main process), or null. */
  shotThumb(id: string): Promise<string | null>
  /** Opens the web dashboard of the current server in the default browser. */
  openWebDashboard(): Promise<void>
  /** The frameless window's own controls: minimize, or close to the tray. */
  windowControl(action: WindowAction): Promise<void>
}

/** Every bridge method but `onView` is one `ipcMain.handle` channel. */
export type BridgeCommand = Exclude<keyof QuartBridge, 'onView'>

/** What the main process implements for the renderer. */
export type BridgeHandlers = Pick<QuartBridge, BridgeCommand>

export const BRIDGE_COMMANDS = [
  'getView',
  'signIn',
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

export const commandChannel = (cmd: BridgeCommand): string => `quart:${cmd}`

/** The one channel the main process pushes views on. */
export const VIEW_CHANNEL = 'quart:view'
