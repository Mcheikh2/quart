/**
 * When the window hides, closes or quits the app. Pure, so the failure paths are tested without
 * Electron: the window may only hide to the tray when a tray exists, otherwise closing it must
 * end the app (a frameless window with nothing behind it would leave a process nobody can reach,
 * still holding the single-instance lock).
 */
import { BRIDGE_COMMANDS, type BridgeHandlers, type WindowAction } from '../../shared/bridge'

/** Hide to the tray while there is one and no quit was asked for; close otherwise. */
export function closeBehaviour(opts: { quitRequested: boolean; hasTray: boolean }): 'hide' | 'close' {
  return !opts.quitRequested && opts.hasTray ? 'hide' : 'close'
}

/** The last window closed: quit, except on macOS while the tray keeps the app reachable. */
export function quitWhenAllClosed(opts: { platform: NodeJS.Platform; hasTray: boolean }): boolean {
  return opts.platform !== 'darwin' || !opts.hasTray
}

/**
 * The bridge while the tracker could not start: the window can still be minimized and closed
 * (it has no system frame); every other command is refused, so the window shows its error state.
 */
export function fallbackHandlers(windowControl: (action: WindowAction) => Promise<void>): BridgeHandlers {
  const refuse = async (): Promise<never> => {
    throw new Error('Quart could not start')
  }
  const handlers = Object.fromEntries(BRIDGE_COMMANDS.map((c) => [c, refuse])) as unknown as BridgeHandlers
  return { ...handlers, windowControl }
}

/** An ordinary quit (tray, Cmd+Q, an update): the queue is sent for up to this long. */
export const QUIT_DRAIN_MS = 3000
/** The whole quit, stop and send included, is cut after this. */
export const QUIT_LIMIT_MS = 5000
/** Windows ending the session: sending is cut shorter, so the stop is written well inside the limit. */
export const SESSION_END_DRAIN_MS = 2500
/** Windows shows "this app is preventing shutdown" after about 5 s: quit before that. */
export const SESSION_END_LIMIT_MS = 4000

type Preventable = { preventDefault?: () => void } | undefined

export interface QuitFlowDeps {
  /** tracker.shutdown: stops the timer at this instant, queues the open block, sends for `drainMs`. */
  shutdown: (opts: { drainMs: number }) => Promise<void>
  /** Resolves after `ms` (setTimeout). */
  wait: (ms: number) => Promise<void>
  /** app.quit(). */
  quit: () => void
  /** Once the shutdown is over (or cut): the tray goes. */
  done?: () => void
  log: (message: string, error?: unknown) => void
}

/**
 * Every way the app ends stops the timer and queues what was counted first, once.
 * - `beforeQuit`: an ordinary quit. Held until the shutdown is done (at most QUIT_LIMIT_MS).
 * - `querySessionEnd`: Windows is about to shut down, restart or log off (the window's
 *   `query-session-end`). On Windows, `before-quit` is never emitted then, so without this
 *   the timer would run on all night. Held for the shutdown (at most SESSION_END_LIMIT_MS),
 *   then the app quits.
 * - `systemShutdown`: macOS is about to shut down (`powerMonitor` 'shutdown'); the same.
 * - `sessionEnd`: Windows ends the session now, whatever we do (forced, or "shut down
 *   anyway"): the stop is queued at once and nothing waits for the network.
 */
export function quitFlow(deps: QuitFlowDeps) {
  let running: Promise<void> | null = null
  let finished = false
  let quitAsked = false
  const quitOnce = () => {
    if (quitAsked) return
    quitAsked = true
    deps.quit()
  }
  const run = (drainMs: number, limitMs: number | null): Promise<void> => {
    running ??= (async () => {
      const shut = deps.shutdown({ drainMs }).catch((e: unknown) => deps.log('Tracker shutdown failed', e))
      if (limitMs === null) await shut
      else {
        const cut = deps.wait(limitMs).then(() => 'cut' as const)
        if ((await Promise.race([shut.then(() => 'done' as const), cut])) === 'cut') {
          deps.log(`The tracker shutdown did not finish within ${limitMs} ms; quitting anyway`)
        }
      }
      finished = true
      deps.done?.()
    })()
    return running
  }
  const hold = (event: Preventable, drainMs: number, limitMs: number) => {
    if (finished) return
    event?.preventDefault?.()
    void run(drainMs, limitMs).then(quitOnce)
  }
  return {
    beforeQuit(event: Preventable): void {
      hold(event, QUIT_DRAIN_MS, QUIT_LIMIT_MS)
    },
    querySessionEnd(event: Preventable): void {
      hold(event, SESSION_END_DRAIN_MS, SESSION_END_LIMIT_MS)
    },
    systemShutdown(event: Preventable): void {
      hold(event, SESSION_END_DRAIN_MS, SESSION_END_LIMIT_MS)
    },
    sessionEnd(): void {
      if (finished || running) return
      void run(0, null)
    },
    /** True once the shutdown is over: windows may really close and the app may quit. */
    get finished(): boolean {
      return finished
    },
  }
}

/** "Stop tracking and quit": the quit never depends on the stop (quitting stops the timer again). */
export async function stopThenQuit(
  stop: () => Promise<void>,
  quit: () => void,
  log: (message: string, error?: unknown) => void,
): Promise<void> {
  try {
    await stop()
  } catch (e) {
    log('Could not stop the timer before quitting', e)
  } finally {
    quit()
  }
}
