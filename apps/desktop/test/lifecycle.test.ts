import { describe, expect, it, vi } from 'vitest'
import {
  closeBehaviour,
  fallbackHandlers,
  QUIT_DRAIN_MS,
  quitFlow,
  quitWhenAllClosed,
  SESSION_END_DRAIN_MS,
  SESSION_END_LIMIT_MS,
  stopThenQuit,
} from '../src/main/windows/lifecycle'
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

describe('quitFlow: every way the app ends stops the timer first', () => {
  /** A fake OS: `shutdown` resolves when told to; `wait` timers fire when told to. */
  function setup() {
    const calls: Array<{ drainMs: number }> = []
    let finish!: () => void
    const shutdown = vi.fn(
      (opts: { drainMs: number }) =>
        new Promise<void>((resolve) => {
          calls.push(opts)
          finish = resolve
        }),
    )
    const waits: Array<{ ms: number; fire: () => void }> = []
    const wait = (ms: number) => new Promise<void>((resolve) => void waits.push({ ms, fire: resolve }))
    const quit = vi.fn()
    const done = vi.fn()
    const log = vi.fn()
    const flow = quitFlow({ shutdown, wait, quit, done, log })
    const event = () => ({ preventDefault: vi.fn() })
    return { flow, shutdown, calls, finish: () => finish(), waits, quit, done, log, event }
  }
  const tick = () => new Promise((r) => setTimeout(r, 0))

  it('Windows asks to end the session (shutdown, restart, log-off): held, stopped and sent within the limit, then quit', async () => {
    const s = setup()
    const q = s.event()
    s.flow.querySessionEnd(q)
    expect(q.preventDefault).toHaveBeenCalled()
    expect(s.calls).toEqual([{ drainMs: SESSION_END_DRAIN_MS }])
    expect(s.waits.map((w) => w.ms)).toEqual([SESSION_END_LIMIT_MS])
    expect(SESSION_END_LIMIT_MS).toBeLessThanOrEqual(5000) // Windows' patience before it offers to force the end
    // Asked again, or the end itself, while it runs: nothing more is started.
    s.flow.querySessionEnd(s.event())
    s.flow.sessionEnd()
    expect(s.shutdown).toHaveBeenCalledTimes(1)
    expect(s.quit).not.toHaveBeenCalled()
    s.finish()
    await tick()
    expect(s.done).toHaveBeenCalledTimes(1)
    expect(s.quit).toHaveBeenCalledTimes(1)
    // The quit that follows passes straight through.
    const bq = s.event()
    s.flow.beforeQuit(bq)
    expect(bq.preventDefault).not.toHaveBeenCalled()
    expect(s.shutdown).toHaveBeenCalledTimes(1)
  })

  it('a shutdown that takes too long is cut at the limit: the app quits anyway', async () => {
    const s = setup()
    s.flow.querySessionEnd(s.event())
    s.waits[0]!.fire()
    await tick()
    expect(s.quit).toHaveBeenCalledTimes(1)
    expect(s.log).toHaveBeenCalledWith(expect.stringMatching(/did not finish/))
  })

  it('the session ends without asking (forced, or "shut down anyway"): the stop is queued at once, nothing is sent', async () => {
    const s = setup()
    s.flow.sessionEnd()
    expect(s.calls).toEqual([{ drainMs: 0 }])
    s.finish()
    await tick()
    expect(s.done).toHaveBeenCalledTimes(1)
  })

  it('macOS shutdown and an ordinary quit go the same way, once', async () => {
    const s = setup()
    s.flow.systemShutdown(undefined) // powerMonitor 'shutdown' may give no event
    const bq = s.event()
    s.flow.beforeQuit(bq)
    expect(bq.preventDefault).toHaveBeenCalled()
    expect(s.shutdown).toHaveBeenCalledTimes(1)
    s.finish()
    await tick()
    expect(s.quit).toHaveBeenCalledTimes(1)

    const t = setup()
    const e = t.event()
    t.flow.beforeQuit(e)
    expect(e.preventDefault).toHaveBeenCalled()
    expect(t.calls).toEqual([{ drainMs: QUIT_DRAIN_MS }])
    t.finish()
    await tick()
    expect(t.quit).toHaveBeenCalledTimes(1)
  })

  it('a failing shutdown is logged and the app still quits', async () => {
    const quit = vi.fn()
    const log = vi.fn()
    const flow = quitFlow({
      shutdown: async () => {
        throw new Error('disk full')
      },
      wait: () => new Promise(() => undefined),
      quit,
      log,
    })
    flow.beforeQuit({ preventDefault: () => undefined })
    await tick()
    expect(log).toHaveBeenCalledWith('Tracker shutdown failed', expect.any(Error))
    expect(quit).toHaveBeenCalledTimes(1)
  })
})
