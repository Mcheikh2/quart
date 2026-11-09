/**
 * What the tray (Windows) / menu-bar (macOS) icon shows, built from the view: pure, so it is
 * tested without Electron. `tray.ts` turns the model into a native menu, which the OS draws.
 */
import { formatDuration, t, type Locale, type Platform } from '@quart/shared'
import type { AppView } from '../shared/bridge'
import { trackingBlocked } from '../shared/status'

export interface TrayItem {
  /** What the item does (`stop`, `start`, `open`, `signIn`, `stopAndQuit`, `quit`), or what it shows. */
  id: string
  label: string
  enabled: boolean
  type?: 'separator'
}

export type TrayState = 'tracking' | 'stopped' | 'signedOut'

export interface TrayStatus {
  state: TrayState
  tooltip: string
  /** macOS: the elapsed time next to the icon while tracking; empty otherwise. */
  title: string
}

/** Longer labels make the native menu wide; the window shows the full name. */
const MAX_LABEL = 40

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

function shorten(label: string): string {
  return label.length <= MAX_LABEL ? label : `${label.slice(0, MAX_LABEL - 1).trimEnd()}…`
}

function elapsedSeconds(view: AppView, now: Date): number {
  if (view.timer.status !== 'running') return 0
  return Math.max(0, Math.floor((now.getTime() - Date.parse(view.timer.startedAt)) / 1000))
}

function stateOf(view: AppView): TrayState {
  if (!view.signedIn) return 'signedOut'
  return view.timer.status === 'running' ? 'tracking' : 'stopped'
}

/** The project the tray's Start would use: the last one, while it still exists. */
export function lastProject(view: AppView): { id: string; name: string; taskId: string | null } | null {
  const sel = view.lastSelection
  if (!sel) return null
  const project = view.projects.find((p) => sameId(p.id, sel.projectId))
  if (!project) return null
  const task = sel.taskId === null ? undefined : project.tasks.find((k) => sameId(k.id, sel.taskId!))
  return { id: project.id, name: project.name, taskId: task ? task.id : null }
}

/**
 * The icon file in resources/icons (scripts/build-icons.mjs): the full mark while tracking, the
 * dial alone (no quarter) otherwise. Windows picks the variant for its taskbar's theme; macOS uses template
 * images the system tints. Electron finds the @1.25x / @1.5x / @2x siblings itself.
 */
export function trayIconFile(state: TrayState, platform: Platform, darkTaskbar: boolean): string {
  const on = state === 'tracking'
  if (platform === 'macos') return on ? 'macOnTemplate.png' : 'macOffTemplate.png'
  return `win-${on ? 'on' : 'off'}-${darkTaskbar ? 'dark' : 'light'}.png`
}

export function trayStatus(view: AppView, locale: Locale, now: Date = new Date()): TrayStatus {
  const state = stateOf(view)
  if (state === 'tracking') {
    const duration = formatDuration(locale, elapsedSeconds(view, now))
    return { state, tooltip: t(locale, 'desktop.tray.tooltip.tracking', { duration }), title: duration }
  }
  return {
    state,
    tooltip: t(locale, state === 'stopped' ? 'desktop.tray.tooltip.stopped' : 'desktop.tray.tooltip.signedOut'),
    title: '',
  }
}

/**
 * The menu for the three states (desktop-tray.png):
 * - tracking: "Tracking, 2h 14m" and the project (shown, not clickable), Stop tracking, Open
 *   Quart, Stop tracking and quit;
 * - stopped: "Stopped, 3h 46m today", "Start: <last project>" (off without one, or while the
 *   company can't track), Open Quart, Quit Quart;
 * - logged out: "Not logged in", Log in…, Quit Quart.
 */
export function buildTrayMenuModel(view: AppView, locale: Locale, now: Date = new Date()): TrayItem[] {
  let sep = 0
  const separator = (): TrayItem => ({ id: `sep-${++sep}`, label: '', enabled: false, type: 'separator' })
  const item = (id: string, label: string, enabled = true): TrayItem => ({ id, label, enabled })
  const state = stateOf(view)

  if (state === 'signedOut') {
    return [
      item('status', t(locale, 'desktop.tray.signedOut'), false),
      separator(),
      item('signIn', t(locale, 'desktop.tray.signIn')),
      separator(),
      item('quit', t(locale, 'desktop.tray.quit')),
    ]
  }

  if (state === 'tracking' && view.timer.status === 'running') {
    const projectId = view.timer.projectId
    const project = view.projects.find((p) => sameId(p.id, projectId))
    const duration = formatDuration(locale, elapsedSeconds(view, now))
    return [
      item('status', t(locale, 'desktop.tray.tracking', { duration }), false),
      ...(project ? [item('project', shorten(project.name), false)] : []),
      separator(),
      item('stop', t(locale, 'desktop.tray.stop')),
      item('open', t(locale, 'desktop.tray.open')),
      separator(),
      item('stopAndQuit', t(locale, 'desktop.tray.stopAndQuit')),
    ]
  }

  const last = lastProject(view)
  const today = formatDuration(locale, view.today.workedSeconds)
  return [
    item('status', t(locale, 'desktop.tray.stopped', { duration: today }), false),
    separator(),
    last
      ? item('start', shorten(t(locale, 'desktop.tray.start', { project: last.name })), !trackingBlocked(view))
      : item('start', t(locale, 'desktop.timer.start'), false),
    item('open', t(locale, 'desktop.tray.open')),
    separator(),
    item('quit', t(locale, 'desktop.tray.quit')),
  ]
}
