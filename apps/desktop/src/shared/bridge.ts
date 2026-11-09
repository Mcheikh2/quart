/**
 * The typed bridge between the main process and the renderer, exposed as `window.quart` by the
 * preload. Types only, plus the channel names: the sandboxed preload imports this file, so it
 * must never pull in a Node or Electron module at runtime.
 */
import type { Locale, ScreenshotDto, TrackingProject, TrackingSettings } from '@quart/shared'
import type { SyncEvent } from '../main/sync/sync-engine'
import type { IdleResolution } from '../main/tracking/idle'
import type { TimerState } from '../main/tracking/timer'

/**
 * What a notice is about. The sync events and `other_device` come from the device-API
 * contract; the rest are local: a stop the server keeps refusing, an unreadable outbox moved
 * aside, a screenshot that could not be captured, a start refused during a sign-in or sign-out.
 */
export type NoticeKind =
  | SyncEvent['type']
  | 'other_device'
  | 'stop_rejected'
  | 'outbox_corrupt'
  | 'capture_failed'
  | 'account_busy'
  | 'mac_permissions'

export interface AppNotice {
  id: string
  kind: NoticeKind
  /** Already translated into the view's locale. */
  text: string
  /** Already translated label of the notice's button, when it has one (e.g. "Open settings"). */
  action?: string
}

export interface AppView {
  signedIn: boolean
  /** `locale` is the one the app uses: the person's choice in the app, else their account's. */
  user: { name: string; email: string; locale: Locale } | null
  company: { name: string; tracking: TrackingSettings } | null
  projects: TrackingProject[]
  timer: TimerState
  /** `activity` is the share of tracked seconds with input over the last 10 minutes (0–1), from this device. */
  today: { workedSeconds: number; activity: number | null }
  week: { workedSeconds: number }
  lastShot: ScreenshotDto | null
  idlePrompt: { idleSince: string } | null
  notices: AppNotice[]
  online: boolean
  /** Changes waiting in the outbox. */
  pending: number
}

export type BridgeResult = { ok: true } | { ok: false; error: string }

export interface QuartBridge {
  getView(): Promise<AppView>
  /** Called with every new view; returns the unsubscribe function. */
  onView(cb: (v: AppView) => void): () => void
  signIn(email: string, password: string): Promise<BridgeResult>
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
] as const satisfies readonly BridgeCommand[]

// Compile-time check: the list above names every command.
type Missing = Exclude<BridgeCommand, (typeof BRIDGE_COMMANDS)[number]>
const everyCommandListed: Missing extends never ? true : never = true
void everyCommandListed

export const commandChannel = (cmd: BridgeCommand): string => `quart:${cmd}`

/** The one channel the main process pushes views on. */
export const VIEW_CHANNEL = 'quart:view'
