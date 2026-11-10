import { app, BrowserWindow, shell, type BrowserWindowConstructorOptions } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isAppUrl, isExternalAllowed, type NavigationPolicy } from './navigation-policy'
import { secureWebPreferences } from './web-preferences'

const EXTERNAL_ALLOW_LIST: readonly string[] = []

function rendererDirUrl(): string {
  return pathToFileURL(join(import.meta.dirname, '../renderer') + '/').href
}

function appPolicy(): NavigationPolicy {
  return {
    devServerUrl: process.env['ELECTRON_RENDERER_URL'],
    rendererDirUrl: rendererDirUrl(),
    externalAllowList: EXTERNAL_ALLOW_LIST
  }
}

/** The URL is the app's own renderer (dev server or bundled files): the only sender IPC accepts. */
export function isTrustedRendererUrl(url: string): boolean {
  return isAppUrl(url, appPolicy())
}

/**
 * Every renderer window is created through this: fixed security prefs (no DevTools once
 * packaged, see web-preferences.ts) plus navigation guards.
 */
export function createSecureWindow(
  opts: BrowserWindowConstructorOptions = {},
  packaged: boolean = app.isPackaged
): BrowserWindow {
  const win = new BrowserWindow({
    ...opts,
    webPreferences: secureWebPreferences(opts.webPreferences ?? {}, {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      packaged
    })
  })
  const policy = appPolicy()
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalAllowed(url, policy)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  const guard = (event: { preventDefault(): void }, url: string): void => {
    if (!isAppUrl(url, policy)) event.preventDefault()
  }
  win.webContents.on('will-navigate', guard)
  win.webContents.on('will-redirect', guard)
  return win
}

export function loadRenderer(win: BrowserWindow): void {
  const dev = process.env['ELECTRON_RENDERER_URL']
  if (dev) void win.loadURL(dev)
  else void win.loadFile(join(import.meta.dirname, '../renderer/index.html'))
}
