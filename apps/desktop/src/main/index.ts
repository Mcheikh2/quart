import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, desktopCapturer, ipcMain, powerMonitor, shell, systemPreferences } from 'electron'
import { pickLocale, type Platform } from '@quart/shared'
import { VIEW_CHANNEL } from '../shared/bridge'
import { QuartClient } from './api/client'
import { safeStorageCipher, warmUpSafeStorage } from './auth/safe-storage-cipher'
import { TokenStore } from './auth/token-store'
import { ElectronScreenCapturer } from './capture/capture'
import { registerIpc } from './ipc'
import { createGetWindowsSampler } from './os/active-window'
import { createInputHook } from './os/input-hook'
import { checkMacPermissions } from './os/mac-permissions'
import { Tracker, trackerBridge } from './tracker'
import { setupUpdater } from './updater'
import { systemClock } from './util/clock'
import { createSecureWindow, isTrustedRendererUrl, loadRenderer } from './windows/secure-window'

const smoke = process.argv.includes('--smoke')
/** The Quart server; `QUART_API_URL` overrides it (Task 15 documents the setting). */
const DEFAULT_API_URL = 'http://localhost:3000'

let tracker: Tracker | null = null
let quitting = false
let askedScreen = false
let askedInput = false

function createWindow(): void {
  const win = createSecureWindow({
    width: 960,
    height: 640,
    show: false,
    backgroundColor: '#e7ebe6'
  })
  win.once('ready-to-show', () => win.show())
  loadRenderer(win)
}

function scheduleEvery(ms: number, fn: () => unknown): () => void {
  const handle = setInterval(() => {
    void Promise.resolve()
      .then(fn)
      .catch((e: unknown) => console.error('Scheduled task failed', e))
  }, ms)
  return () => clearInterval(handle)
}

/** Update checks run only in a packaged app with QUART_UPDATE_URL set; otherwise nothing is loaded or fetched. */
async function startUpdater(): Promise<void> {
  const feedUrl = process.env['QUART_UPDATE_URL']
  if (!app.isPackaged || !feedUrl?.trim()) return
  try {
    const mod = await import('electron-updater')
    const autoUpdater = (mod.default?.autoUpdater ?? mod.autoUpdater)
    setupUpdater({ autoUpdater, feedUrl, scheduleEvery })
  } catch (e) {
    console.error('The updater could not start', e)
  }
}

/** Builds the real adapters around the tracker; all of its logic is tested with fakes. */
async function startTracker(): Promise<Tracker> {
  await warmUpSafeStorage()
  const dataDir = app.getPath('userData')
  const tokens = new TokenStore(join(dataDir, 'token.bin'), safeStorageCipher)
  const client = new QuartClient({
    baseUrl: process.env['QUART_API_URL'] ?? DEFAULT_API_URL,
    getToken: () => tokens.current()
  })
  const platform: Platform = process.platform === 'darwin' ? 'macos' : 'windows'
  const t = new Tracker({
    dataDir,
    clock: systemClock,
    scheduleEvery,
    rand: Math.random,
    newId: randomUUID,
    powerMonitor: {
      on: (event, fn) => powerMonitor.on(event as 'suspend', fn),
      removeListener: (event, fn) => powerMonitor.removeListener(event as 'suspend', fn)
    },
    client,
    tokens,
    inputHook: createInputHook(),
    sampler: createGetWindowsSampler(),
    capturer: new ElectronScreenCapturer(),
    // sharp loads on the first screenshot, not at launch.
    encode: async (images, opts) => (await import('./capture/encode')).encodeShot(images, opts),
    platform,
    deviceName: hostname(),
    systemLocale: pickLocale(app.getLocale()),
    checkMacPermissions: () => {
      const p = checkMacPermissions({ platform: process.platform, systemPreferences })
      // Registers the app in the Screen Recording list (macOS adds it only after a first capture attempt).
      if (p.screen === 'not-determined' && !askedScreen) {
        askedScreen = true
        void desktopCapturer
          .getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } })
          .catch(() => undefined)
      }
      // Shows the system's Accessibility prompt once; later checks never prompt.
      if (p.input === false && !askedInput) {
        askedInput = true
        systemPreferences.isTrustedAccessibilityClient(true)
      }
      return p
    },
    openExternal: (url) => shell.openExternal(url)
  })
  await t.start()
  registerIpc(ipcMain, trackerBridge(t), (event) => isTrustedRendererUrl(event.senderFrame?.url ?? ''))
  t.onView((view) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(VIEW_CHANNEL, view)
    }
  })
  return t
}

if (smoke) {
  void app.whenReady().then(async () => {
    const { runSmoke } = await import('../../scripts/smoke-native')
    app.exit(await runSmoke())
  })
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
  void app.whenReady().then(async () => {
    try {
      tracker = await startTracker()
    } catch (e) {
      console.error('The tracker could not start', e)
    }
    createWindow()
    void startUpdater()
    // Coming back from System Settings: clear the permission notice without a restart.
    app.on('browser-window-focus', () => tracker?.recheckPermissions())
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
  // Quitting stops the timer and queues what was counted before the process ends.
  app.on('before-quit', (event) => {
    if (quitting || !tracker) return
    event.preventDefault()
    quitting = true
    void tracker
      .shutdown()
      .catch((e: unknown) => console.error('Tracker shutdown failed', e))
      .finally(() => app.quit())
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
