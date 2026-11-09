import { describe, expect, it, vi } from 'vitest'
import { closeBehaviour, fallbackHandlers, quitWhenAllClosed, stopThenQuit } from '../src/main/windows/lifecycle'
import { BRIDGE_COMMANDS } from '../src/shared/bridge'

describe('window lifecycle', () => {
  it('a failed tracker start: closing the window quits instead of hiding it', () => {
    // No tray (the tracker or the tray failed to start): nowhere to come back to, so it closes…
    expect(closeBehaviour({ quitRequested: false, hasTray: false })).toBe('close')
    // …and the last window closing quits, on macOS too.
    expect(quitWhenAllClosed({ platform: 'win32', hasTray: false })).toBe(true)
    expect(quitWhenAllClosed({ platform: 'darwin', hasTray: false })).toBe(true)
  })

  it('with a tray the window hides to it, until a quit is asked for', () => {
    expect(closeBehaviour({ quitRequested: false, hasTray: true })).toBe('hide')
    expect(closeBehaviour({ quitRequested: true, hasTray: true })).toBe('close')
    expect(quitWhenAllClosed({ platform: 'win32', hasTray: true })).toBe(true)
    expect(quitWhenAllClosed({ platform: 'darwin', hasTray: true })).toBe(false)
  })

  it('without a tracker the window can still be moved, minimized and closed; every other command is refused', async () => {
    const windowControl = vi.fn(async () => undefined)
    const h = fallbackHandlers(windowControl)
    expect(Object.keys(h).sort()).toEqual([...BRIDGE_COMMANDS].sort())
    await h.windowControl('close')
    expect(windowControl).toHaveBeenCalledWith('close')
    await expect(h.getView()).rejects.toThrow(/could not start/i)
    await expect(h.signIn('a@b.c', 'pw')).rejects.toThrow(/could not start/i)
    await expect(h.start('x', null)).rejects.toThrow(/could not start/i)
  })

  it('"Stop tracking and quit" quits even when the stop fails', async () => {
    const quit = vi.fn()
    const log = vi.fn()
    await stopThenQuit(async () => {
      throw new Error('disk full')
    }, quit, log)
    expect(quit).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('Could not stop the timer before quitting', expect.any(Error))

    const order: string[] = []
    await stopThenQuit(
      async () => void order.push('stop'),
      () => order.push('quit'),
      log,
    )
    expect(order).toEqual(['stop', 'quit'])
  })
})
