/**
 * The window's view-models: pure functions from the bridge's view to the words and numbers the
 * screens show. No React, no DOM, no clock of their own (`now` and the time zone come in), so
 * they are tested directly.
 */
import { formatClock, formatDuration, formatPercent, pickLocale, t, type Locale, type ScreenshotDto } from '@quart/shared'
import type { AppNotice, AppView, NoticeKind } from './bridge'
import { companySuspended, trackingBlocked } from './status'

const MINUTE_MS = 60_000
const BLOCK_MS = 10 * MINUTE_MS

/** The machine's time zone: the desktop app shows the person's own clock. */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

const clock = (instant: number | string, tz: string) => formatClock(new Date(instant), tz)

function dayOf(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms))
}

/** "02:14:36"; hours keep going past 99. */
export function formatTimer(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const two = (n: number) => String(n).padStart(2, '0')
  return `${two(Math.floor(s / 3600))}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`
}

export function elapsedSeconds(view: AppView, now: Date): number {
  if (view.timer.status !== 'running') return 0
  return Math.max(0, Math.floor((now.getTime() - Date.parse(view.timer.startedAt)) / 1000))
}

/* ---------- stats ---------- */

export interface StatsModel {
  today: string
  week: string
  /** "81 %", or a dash when nothing was tracked in the last 10 minutes. */
  activity: string
  activityRatio: number | null
}

export function statsModel(view: AppView, locale: Locale): StatsModel {
  const ratio = view.today.activity
  return {
    today: formatDuration(locale, view.today.workedSeconds),
    week: formatDuration(locale, view.week.workedSeconds),
    activity: ratio === null ? '–' : formatPercent(locale, ratio),
    activityRatio: ratio,
  }
}

/* ---------- timer window ---------- */

export interface ShotModel {
  id: string
  /** "11:58, écran principal", "11:58, 2 écrans", or "11:58" when the screen count isn't known. */
  meta: string
  /** `delete`: the button; `waiting`: its 10 minutes aren't over; `unavailable`: suspended. */
  state: 'delete' | 'waiting' | 'unavailable'
  text: string
}

export interface TimerModel {
  running: boolean
  timer: string
  /** The line under the timer, or null for none. */
  since: string | null
  strip: { label: string; detail: string }
  /** Read-only and suspended hide the project and task pickers. */
  showPickers: boolean
  canStart: boolean
  shot: ShotModel | null
}

export function timerModel(view: AppView, locale: Locale, now: Date, tz: string): TimerModel {
  const running = view.timer.status === 'running'
  const blocked = trackingBlocked(view)
  const macWaiting = view.notices.some((n) => n.kind === 'mac_permissions')
  const nowMs = now.getTime()

  let since: string | null = null
  if (view.timer.status === 'running') {
    since = t(locale, 'desktop.timer.startedAt', { time: clock(view.timer.startedAt, tz) })
  } else if (macWaiting) {
    since = t(locale, 'desktop.timer.waitingMac')
  } else if (view.lastStoppedAt && dayOf(Date.parse(view.lastStoppedAt), tz) === dayOf(nowMs, tz)) {
    const time = clock(view.lastStoppedAt, tz)
    since = t(locale, view.lastStopByStatus ? 'desktop.timer.stoppedByStatus' : 'desktop.timer.stoppedAt', { time })
  }

  const perBlock = view.company?.tracking.screenshotsPer10Min ?? 0
  const detail =
    perBlock === 0
      ? t(locale, 'desktop.timer.shots.none')
      : t(locale, perBlock === 1 ? 'desktop.timer.shots.one' : 'desktop.timer.shots.many', { count: perBlock })

  return {
    running,
    timer: formatTimer(elapsedSeconds(view, now)),
    since,
    strip: running
      ? { label: t(locale, 'desktop.timer.tracking'), detail }
      : { label: t(locale, 'desktop.timer.stopped'), detail: t(locale, 'desktop.timer.nothingRecorded') },
    showPickers: !blocked,
    canStart: !blocked && !macWaiting,
    shot: view.lastShot ? shotModel(view, view.lastShot, locale, nowMs, tz) : null,
  }
}

function shotModel(view: AppView, shot: ScreenshotDto, locale: Locale, nowMs: number, tz: string): ShotModel {
  const time = clock(shot.takenAt, tz)
  // The screen count is known only for the screenshots this device took: otherwise, the time alone.
  const displays = view.lastShotDisplays
  const meta =
    displays === null
      ? time
      : displays > 1
        ? t(locale, 'desktop.shot.meta.many', { time, count: displays })
        : t(locale, 'desktop.shot.meta.one', { time })
  const base = { id: shot.id, meta }
  if (companySuspended(view)) return { ...base, state: 'unavailable', text: t(locale, 'desktop.shot.unavailable') }
  const deletableAt = Date.parse(shot.blockStart) + BLOCK_MS
  if (nowMs < deletableAt) {
    return { ...base, state: 'waiting', text: t(locale, 'desktop.shot.deletableFrom', { time: clock(deletableAt, tz) }) }
  }
  return { ...base, state: 'delete', text: t(locale, 'desktop.shot.delete') }
}

export interface StartupFailureModel {
  locale: Locale
  platform: AppView['platform']
  title: string
  body: string
}

/**
 * The window when the main process couldn't start the tracker (no view to show): the system's
 * language and the platform's title bar, so the frameless window can still be closed.
 */
export function startupFailureModel(language: string, userAgent: string): StartupFailureModel {
  const locale = pickLocale(language)
  return {
    locale,
    platform: /Macintosh|Mac OS X/.test(userAgent) ? 'macos' : 'windows',
    title: t(locale, 'desktop.startFailed.title'),
    body: t(locale, 'desktop.startFailed.body'),
  }
}

/** "quart.example.com" or "localhost:3100", for the sign-in footer. */
function serverHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** "CR" for Camille Roux: first and last word. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) return '?'
  const first = words[0]!.charAt(0)
  const last = words.length > 1 ? words[words.length - 1]!.charAt(0) : ''
  return (first + last).toUpperCase()
}

/* ---------- notices ---------- */

/** Most serious first. */
export const NOTICE_ORDER: readonly NoticeKind[] = [
  'company_suspended',
  'company_read_only',
  'mac_permissions',
  'outbox_corrupt',
  'stop_rejected',
  'dropped',
  'signed_out',
  'other_device',
  'capture_failed',
  'account_busy',
]

const rank = (k: NoticeKind) => {
  const i = NOTICE_ORDER.indexOf(k)
  return i === -1 ? NOTICE_ORDER.length : i
}

/** The most serious notice is shown in full; the rest fold into one counted line. */
export function orderNotices(notices: readonly AppNotice[]): { top: AppNotice | null; rest: AppNotice[] } {
  const sorted = [...notices].sort((a, b) => rank(a.kind) - rank(b.kind))
  return { top: sorted[0] ?? null, rest: sorted.slice(1) }
}

/** States (read-only, suspended, missing macOS permissions) stay until the state changes. */
export function isDismissible(kind: NoticeKind): boolean {
  return kind !== 'company_read_only' && kind !== 'company_suspended' && kind !== 'mac_permissions'
}

export type NoticeTone = 'neutral' | 'work' | 'attn' | 'ro' | 'susp'

/** By meaning, never by colour alone: every tone also has its own icon. */
export function noticeTone(kind: NoticeKind): NoticeTone {
  switch (kind) {
    case 'other_device':
      return 'work'
    case 'company_read_only':
      return 'ro'
    case 'company_suspended':
      return 'susp'
    case 'stop_rejected':
    case 'dropped':
    case 'outbox_corrupt':
    case 'mac_permissions':
      return 'attn'
    default:
      return 'neutral'
  }
}

/* ---------- sync footer ---------- */

export interface TextPart {
  text: string
  strong?: boolean
  /** Figures: tabular, narrower. */
  num?: boolean
}

export interface FooterModel {
  icon: 'ok' | 'sync' | 'offline' | 'kept' | 'server' | null
  parts: TextPart[]
}

/** Splits a "{count} …" sentence so the number can be set apart. */
function counted(template: string, count: number, numPart: Omit<TextPart, 'text'>): TextPart[] {
  const [before = '', after = ''] = template.split('{count}')
  const parts: TextPart[] = [{ text: before }, { text: String(count), ...numPart }, { text: after }]
  return parts.filter((p) => p.text !== '')
}

export function syncFooterModel(view: AppView, locale: Locale, tz: string): FooterModel {
  const form = (n: number) => (n === 1 ? 'one' : 'many')
  if (!view.signedIn) {
    if (view.pending > 0) {
      return { icon: 'kept', parts: counted(t(locale, `desktop.sync.kept.${form(view.pending)}`), view.pending, { num: true }) }
    }
    if (view.serverUrl !== view.defaultServerUrl) {
      return { icon: 'server', parts: [{ text: t(locale, 'desktop.signIn.serverFooter', { host: serverHost(view.serverUrl) }) }] }
    }
    return { icon: null, parts: [] }
  }
  if (!view.online) {
    const offline: TextPart = { text: t(locale, 'desktop.sync.offline'), strong: true }
    if (view.pending === 0) return { icon: 'offline', parts: [offline, { text: `, ${t(locale, 'desktop.sync.nothingWaiting')}` }] }
    const kept = counted(t(locale, `desktop.sync.kept.${form(view.pending)}`), view.pending, { num: true })
    return { icon: 'offline', parts: [offline, { text: ', ' }, ...kept] }
  }
  if (view.pending > 0) {
    return {
      icon: 'sync',
      parts: counted(t(locale, `desktop.sync.waiting.${form(view.pending)}`), view.pending, { strong: true, num: true }),
    }
  }
  if (view.lastSyncAt === null) return { icon: null, parts: [] }
  return { icon: 'ok', parts: [{ text: t(locale, 'desktop.sync.synced', { time: clock(view.lastSyncAt, tz) }) }] }
}

/* ---------- idle prompt ---------- */

export interface IdlePromptModel {
  minutes: number
  title: string
  body: string
  keep: string
  /** Where the idle span starts on the bar, 0–1. */
  idleStart: number
  axis: { from: string; idle: string; to: string }
}

export function idlePromptModel(view: AppView, locale: Locale, now: Date, tz: string): IdlePromptModel | null {
  if (!view.idlePrompt) return null
  const since = Date.parse(view.idlePrompt.idleSince)
  const end = Math.max(now.getTime(), since)
  const idleMs = end - since
  const minutes = Math.max(1, Math.round(idleMs / MINUTE_MS))
  // Some worked time before the gap, for context: 20 minutes, or more for a long gap.
  const lead = Math.max(20 * MINUTE_MS, 0.6 * idleMs)
  const startedAt = view.timer.status === 'running' ? Date.parse(view.timer.startedAt) : Number.NEGATIVE_INFINITY
  const from = Math.max(since - lead, Math.min(startedAt, since))
  const total = Math.max(1, end - from)
  return {
    minutes,
    title: t(locale, 'desktop.idle.title', { time: clock(since, tz), minutes }),
    body: t(locale, minutes === 1 ? 'desktop.idle.body.one' : 'desktop.idle.body.many', { minutes }),
    keep: t(locale, minutes === 1 ? 'desktop.idle.keep.one' : 'desktop.idle.keep.many', { minutes }),
    idleStart: (since - from) / total,
    axis: { from: clock(from, tz), idle: clock(since, tz), to: clock(end, tz) },
  }
}

/* ---------- delete confirmation ---------- */

export interface DeleteSheetModel {
  badge: string
  title: string
  body: string
  confirm: string
  /** The bar: the slot that goes, between 20 minutes before and up to 4 after. */
  cut: { left: number; width: number }
  after: { left: number; width: number }
  axis: { from: string; start: string; end: string }
}

export function deleteSheetModel(shot: ScreenshotDto, locale: Locale, now: Date, tz: string): DeleteSheetModel {
  const start = Date.parse(shot.blockStart)
  const end = start + BLOCK_MS
  const from = start - 20 * MINUTE_MS
  const to = Math.max(end, Math.min(now.getTime(), end + 4 * MINUTE_MS))
  const total = to - from
  return {
    badge: t(locale, 'desktop.deleteShot.badge', { time: clock(shot.takenAt, tz) }),
    title: t(locale, 'desktop.deleteShot.title'),
    body: t(locale, 'desktop.deleteShot.body', { from: clock(start, tz), to: clock(end, tz) }),
    confirm: t(locale, 'desktop.deleteShot.confirm'),
    cut: { left: (start - from) / total, width: BLOCK_MS / total },
    after: { left: (end - from) / total, width: (to - end) / total },
    axis: { from: clock(from, tz), start: clock(start, tz), end: clock(end, tz) },
  }
}
