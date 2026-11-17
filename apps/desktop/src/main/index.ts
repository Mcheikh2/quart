import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, desktopCapturer, ipcMain, Menu, powerMonitor, shell, systemPreferences } from 'electron'
import { MAX_THUMB_BYTES, pickLocale, type Locale, type Platform } from '@quart/shared'
import { VIEW_CHANNEL, type WindowAction } from '../shared/bridge'
import { QuartClient } from './api/client'
import { appMenuTemplate } from './app-menu'
import { fetchImage } from './api/fetch-image'
import { clerkTokenSource } from './auth/clerk-token-source'
import { safeStorageCipher, warmUpSafeStorage } from './auth/safe-storage-cipher'
import { TokenStore } from './auth/token-store'
import { ElectronScreenCapturer } from './capture/capture'
import { runtimeConfig } from './config/app-config'
import { ServerSetting } from './config/server-setting'
import { registerIpc } from './ipc'
import { createGetWindowsSampler } from './os/active-window'
import { createInputHook } from './os/input-hook'
import { checkMacPermissions } from './os/mac-permissions'
import { readTaskbarDark } from './os/taskbar-theme'
import { Tracker, trackerBridge } from './tracker'
import { QuartTray } from './tray'
import { setupUpdater } from './updater'
import { systemClock } from './util/clock'
import { closeBehaviour, fallbackHandlers, quitFlow, quitWhenAllClosed, stopThenQuit } from './windows/lifecycle'
import { createSecureWindow, isTrustedRendererUrl, loadRenderer } from './windows/secure-window'

const smoke = process.argv.includes('--smoke')
/**
 * The default server and the update feed, fixed in the build; the environment overrides them
 * only in development (config/app-config.ts).
 */
const config = runtimeConfig({
  packaged: app.isPackaged,
  env: process.env,
  built: { apiUrl: __QUART_DEFAULT_API_URL__, updateUrl: __QUART_UPDATE_URL__ }
})
const platform: Platform = process.platform === 'darwin' ? 'macos' : 'windows'
const THUMB_TIMEOUT_MS = 15_000
const WM_SETTINGCHANGE = 0x001a

let tracker: Tracker | null = null
let tray: QuartTray | null = null
let mainWindow: BrowserWindow | null = null
/** A quit was asked for: windows may really close from now on. */
let quitRequested = false
/** How the app ends once the tracker runs: the timer is stopped first, whichever way (lifecycle.ts). */
let quitting: ReturnType<typeof quitFlow> | null = null
let askedScreen = false
let askedInput = false
let menuLocale: Locale | null = null

/** No menu in a packaged Windows build; a minimal one on macOS, in the app's language (app-menu.ts). */
function applyAppMenu(locale: Locale): void {
  if (locale === menuLocale) return
  menuLocale = locale
  const template = appMenuTemplate({ platform: process.platform, packaged: app.isPackaged, locale })
  Menu.setApplicationMenu(template ? Menu.buildFromTemplate(template) : null)
}

/**
 * The timer window, 380 × 600 as drawn: no system frame (the page draws its own title bar),
 * except the macOS traffic lights, kept native and placed in that bar. Closing it hides it to
 * the tray, where tracking goes on until Quart is quit; with no tray (it, or the tracker, failed
 * to start) closing it really closes it, and the app quits.
 */
function createWindow(): BrowserWindow {
  const win = createSecureWindow({
    width: 380,
    height: 600,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    title: 'Quart',
    backgroundColor: '#FFFFFF',
    ...(platform === 'macos'
      ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 12, y: 13 } }
      : { frame: false }),
  })
  win.once('ready-to-show', () => win.show())
  win.on('close', (event) => {
    if (closeBehaviour({ quitRequested, hasTray: tray !== null }) === 'close') return
    event.preventDefault()
    win.hide()
  })
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
  })
  if (platform === 'windows') {
    // Windows tells every top-level window, hidden ones too, when a setting such as the taskbar's
    // light or dark mode changes.
    win.hookWindowMessage(WM_SETTINGCHANGE, () => scheduleTaskbarRead())
    // A shutdown, restart or log-off never emits before-quit on Windows: stop the timer here.
    win.on('query-session-end', (event) => {
      quitRequested = true
      quitting?.querySessionEnd(event)
    })
    win.on('session-end', () => {
      quitRequested = true
      quitting?.sessionEnd()
    })
  }
  loadRenderer(win)
  return win
}

let taskbarRead: ReturnType<typeof setTimeout> | null = null

/** Re-reads the taskbar mode for the tray icon, once a burst of setting messages is over. */
function scheduleTaskbarRead(): void {
  if (taskbarRead) clearTimeout(taskbarRead)
  taskbarRead = setTimeout(() => {
    taskbarRead = null
    void readTaskbarDark().then((dark) => {
      if (dark !== null) tray?.setTaskbarDark(dark)
    })
  }, 300)
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

async function windowControl(action: WindowAction): Promise<void> {
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  if (action === 'minimize') win.minimize()
  else win.close()
}

function scheduleEvery(ms: number, fn: () => unknown): () => void {
  const handle = setInterval(() => {
    void Promise.resolve()
      .then(fn)
      .catch((e: unknown) => console.error('Scheduled task failed', e))
  }, ms)
  return () => clearInterval(handle)
}

/** Update checks run only in a packaged app built with a feed; otherwise nothing is loaded or fetched. */
async function startUpdater(): Promise<void> {
  const feedUrl = config.updateUrl
  if (!app.isPackaged || !feedUrl) return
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
  const server = new ServerSetting(config.apiUrl)
  const client = new QuartClient({
    baseUrl: () => server.url,
    getToken: () => tokens.current()
  })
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
    // 6b: the Clerk sign-in window. Until then only a development build signs in, with the fake.
    tokenSource: await clerkTokenSource(process.env, { baseUrl: () => server.url }),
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
    openExternal: (url) => shell.openExternal(url),
    server,
    // "Avancé" (another server address) exists in development builds only (spec §4.2).
    customServer: import.meta.env.DEV,
    sellerContact: __QUART_SELLER_CONTACT__,
    // Main-process only; bounded in time and size while it streams.
    fetchImage: (url) => fetchImage(url, { maxBytes: MAX_THUMB_BYTES, timeoutMs: THUMB_TIMEOUT_MS })
  })
  await t.start()
  registerIpc(ipcMain, trackerBridge(t, { windowControl }), (event) => isTrustedRendererUrl(event.senderFrame?.url ?? ''))
  t.onView((view) => {
    tray?.update(view)
    applyAppMenu(view.locale)
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(VIEW_CHANNEL, view)
    }
  })
  return t
}

function startTray(t: Tracker): void {
  try {
    tray = new QuartTray(platform, {
      showWindow,
      start: (projectId, taskId) => t.startTimer(projectId, taskId),
      stop: () => t.stop(),
      stopAndQuit: () => stopThenQuit(() => t.stop(), () => app.quit(), (m, e) => console.error(m, e)),
      quit: () => app.quit()
    })
    tray.update(t.view())
    if (platform === 'windows') scheduleTaskbarRead()
  } catch (e) {
    console.error('The tray icon could not start', e)
  }
}

if (smoke) {
  void app.whenReady().then(async () => {
    const { runSmoke } = await import('../../scripts/smoke-native')
    app.exit(await runSmoke())
  })
} else if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => showWindow())
  void app.whenReady().then(async () => {
    applyAppMenu(pickLocale(app.getLocale()))
    try {
      const t = await startTracker()
      tracker = t
      quitting = quitFlow({
        shutdown: (opts) => t.shutdown(opts),
        wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        quit: () => app.quit(),
        done: () => {
          tray?.destroy()
          tray = null
        },
        log: (message, error) => console.error(message, error ?? '')
      })
      // macOS is about to shut down or restart (on Windows the window's session events do this).
      powerMonitor.on('shutdown', ((event?: Electron.Event) => {
        quitRequested = true
        quitting?.systemShutdown(event)
      }) as () => void)
      applyAppMenu(t.view().locale)
      startTray(t)
    } catch (e) {
      console.error('The tracker could not start', e)
      // The window still needs its own controls: it shows its error state and can be closed.
      try {
        registerIpc(ipcMain, fallbackHandlers(windowControl), (event) => isTrustedRendererUrl(event.senderFrame?.url ?? ''))
      } catch (err) {
        console.error('The window controls could not be registered', err)
      }
    }
    mainWindow = createWindow()
    void startUpdater()
    // Coming back from System Settings: clear the permission notice without a restart.
    app.on('browser-window-focus', () => tracker?.recheckPermissions())
    app.on('activate', () => showWindow())
  })
  // Quitting stops the timer and queues what was counted before the process ends.
  app.on('before-quit', (event) => {
    quitRequested = true
    quitting?.beforeQuit(event)
  })
  app.on('window-all-closed', () => {
    if (quitWhenAllClosed({ platform: process.platform, hasTray: tray !== null })) app.quit()
  })
}
