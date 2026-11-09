import type { AppUpdater } from 'electron-updater'

export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface UpdaterDeps {
  autoUpdater: Pick<AppUpdater, 'setFeedURL' | 'checkForUpdatesAndNotify' | 'on'>
  /** `QUART_UPDATE_URL`; without it updates are off and nothing touches the network. */
  feedUrl: string | undefined
  scheduleEvery: (ms: number, fn: () => unknown) => () => void
}

/** Checks a generic update feed at launch and every 6 h. Disabled (no network) without a feed URL. */
export function setupUpdater(deps: UpdaterDeps): { enabled: boolean } {
  const url = deps.feedUrl?.trim()
  if (!url) return { enabled: false }
  const { autoUpdater } = deps
  autoUpdater.setFeedURL({ provider: 'generic', url })
  autoUpdater.on('error', (e: unknown) => console.error('Update error', e))
  const fail = (e: unknown): void => console.error('Update check failed', e)
  const check = (): void => {
    try {
      void Promise.resolve(autoUpdater.checkForUpdatesAndNotify()).catch(fail)
    } catch (e) {
      fail(e)
    }
  }
  check()
  deps.scheduleEvery(UPDATE_INTERVAL_MS, check)
  return { enabled: true }
}
