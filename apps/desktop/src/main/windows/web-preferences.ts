import type { WebPreferences } from 'electron'

/**
 * The web preferences every renderer window gets. The security settings always win over what a
 * caller passes, and a packaged build can never open DevTools, whatever a menu, a shortcut or a
 * later `openDevTools()` call asks for. Pure, so it is tested without Electron.
 */
export function secureWebPreferences(
  base: WebPreferences,
  opts: { preload: string; packaged: boolean },
): WebPreferences {
  return {
    ...base,
    preload: opts.preload,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    devTools: !opts.packaged,
  }
}
