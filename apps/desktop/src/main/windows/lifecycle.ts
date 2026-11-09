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
