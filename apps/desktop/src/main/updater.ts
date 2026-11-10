import type { AppUpdater } from 'electron-updater'
import { secureUrl } from '../shared/server-url'

export const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000

export interface UpdaterDeps {
  autoUpdater: Pick<AppUpdater, 'setFeedURL' | 'checkForUpdatesAndNotify' | 'on'>
  /** The build's update feed; without it updates are off and nothing touches the network. */
  feedUrl: string | undefined
  scheduleEvery: (ms: number, fn: () => unknown) => () => void
}

/**
 * Checks a generic update feed at launch and every 6 h. Disabled (no network) without a feed
 * URL, and for a feed that isn't https (plain http only on this computer): the app isn't signed,
 * so nothing else would stop a network on the way from serving its own installer.
 */
export function setupUpdater(deps: UpdaterDeps): { enabled: boolean } {
  const url = deps.feedUrl?.trim()
  if (!url) return { enabled: false }
  if (!secureUrl(url)) {
    console.error('Updates are off: the update feed must be an https address', url)
    return { enabled: false }
  }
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
