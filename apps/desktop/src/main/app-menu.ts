/**
 * The application menu, as a template for `Menu.buildFromTemplate`; `null` means no menu
 * (`Menu.setApplicationMenu(null)`). Pure, so it is tested without Electron.
 *
 * - Packaged on Windows: no menu. The window has no frame, so a menu bar never shows, but
 *   Electron's default menu would still answer its shortcuts: Ctrl+R reloads the window and
 *   Ctrl+Shift+I opens DevTools.
 * - Packaged on macOS: the app menu (About, Hide, Hide Others, Show All, Quit) and Edit, which
 *   macOS needs for copy and paste in the fields. No View menu, so no Reload or DevTools.
 * - Development: the same, plus a View menu with Reload and DevTools.
 */
import type { MenuItemConstructorOptions } from 'electron'
import { t, type Locale } from '@quart/shared'

export function appMenuTemplate(opts: {
  platform: NodeJS.Platform
  packaged: boolean
  locale: Locale
}): MenuItemConstructorOptions[] | null {
  const { platform, packaged, locale } = opts
  const menu: MenuItemConstructorOptions[] = []

  if (platform === 'darwin') {
    menu.push(
      {
        // macOS shows the app's name here, whatever the label.
        label: 'Quart',
        submenu: [
          { role: 'about', label: t(locale, 'desktop.menu.about') },
          { type: 'separator' },
          { role: 'hide', label: t(locale, 'desktop.menu.hide') },
          { role: 'hideOthers', label: t(locale, 'desktop.menu.hideOthers') },
          { role: 'unhide', label: t(locale, 'desktop.menu.showAll') },
          { type: 'separator' },
          { role: 'quit', label: t(locale, 'desktop.menu.quit') }
        ]
      },
      {
        label: t(locale, 'desktop.menu.edit'),
        submenu: [
          { role: 'undo', label: t(locale, 'desktop.menu.undo') },
          { role: 'redo', label: t(locale, 'desktop.menu.redo') },
          { type: 'separator' },
          { role: 'cut', label: t(locale, 'desktop.menu.cut') },
          { role: 'copy', label: t(locale, 'desktop.menu.copy') },
          { role: 'paste', label: t(locale, 'desktop.menu.paste') },
          { role: 'selectAll', label: t(locale, 'desktop.menu.selectAll') }
        ]
      }
    )
  }

  if (!packaged) {
    // Development only, never translated.
    menu.push({
      label: 'View',
      submenu: [{ role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }]
    })
  }

  return menu.length > 0 ? menu : null
}
