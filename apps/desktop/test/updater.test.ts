import { describe, expect, it, vi } from 'vitest'
import { setupUpdater, UPDATE_INTERVAL_MS } from '../src/main/updater'

function fakes() {
  const autoUpdater = {
    setFeedURL: vi.fn(),
    checkForUpdatesAndNotify: vi.fn().mockResolvedValue(null),
    on: vi.fn()
  }
  const scheduled: Array<{ ms: number; fn: () => unknown }> = []
  const scheduleEvery = vi.fn((ms: number, fn: () => unknown) => {
    scheduled.push({ ms, fn })
    return () => undefined
  })
  return { autoUpdater, scheduled, scheduleEvery }
}

describe('setupUpdater', () => {
  it('updater disabled without a feed URL', () => {
    const f = fakes()
    for (const feedUrl of [undefined, '', '   ']) {
      const result = setupUpdater({ autoUpdater: f.autoUpdater, feedUrl, scheduleEvery: f.scheduleEvery })
      expect(result).toEqual({ enabled: false })
    }
    expect(f.autoUpdater.setFeedURL).not.toHaveBeenCalled()
    expect(f.autoUpdater.checkForUpdatesAndNotify).not.toHaveBeenCalled()
    expect(f.autoUpdater.on).not.toHaveBeenCalled()
    expect(f.scheduleEvery).not.toHaveBeenCalled()
  })

  it('updater checks at launch and every 6 h with a feed URL', () => {
    const f = fakes()
    const result = setupUpdater({
      autoUpdater: f.autoUpdater,
      feedUrl: 'https://updates.example.com/quart',
      scheduleEvery: f.scheduleEvery
    })
    expect(result).toEqual({ enabled: true })
    expect(f.autoUpdater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: 'https://updates.example.com/quart'
    })
    expect(f.autoUpdater.checkForUpdatesAndNotify).toHaveBeenCalledTimes(1)
    expect(UPDATE_INTERVAL_MS).toBe(6 * 60 * 60 * 1000)
    expect(f.scheduled).toHaveLength(1)
    expect(f.scheduled[0]!.ms).toBe(UPDATE_INTERVAL_MS)
    void f.scheduled[0]!.fn()
    expect(f.autoUpdater.checkForUpdatesAndNotify).toHaveBeenCalledTimes(2)
  })

  it('a failing check is logged, never thrown', async () => {
    const f = fakes()
    f.autoUpdater.checkForUpdatesAndNotify.mockRejectedValue(new Error('offline'))
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    expect(() =>
      setupUpdater({ autoUpdater: f.autoUpdater, feedUrl: 'https://x.test', scheduleEvery: f.scheduleEvery })
    ).not.toThrow()
    await new Promise((r) => setTimeout(r, 0))
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })
})
