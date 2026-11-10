import { describe, expect, it } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { appMenuTemplate } from '../src/main/app-menu'

/** Every role in the menu, submenus included. */
function roles(items: MenuItemConstructorOptions[]): string[] {
  return items.flatMap((item) => [
    ...(item.role ? [item.role] : []),
    ...(Array.isArray(item.submenu) ? roles(item.submenu) : [])
  ])
}

const DEV_ONLY = ['reload', 'forceReload', 'toggleDevTools', 'viewMenu', 'windowMenu', 'fileMenu', 'appMenu']

describe('application menu', () => {
  it('a packaged Windows build has no application menu (no Reload or DevTools shortcuts)', () => {
    expect(appMenuTemplate({ platform: 'win32', packaged: true, locale: 'fr' })).toBeNull()
    expect(appMenuTemplate({ platform: 'win32', packaged: true, locale: 'en' })).toBeNull()
  })

  it('a packaged macOS build has only the app menu and Edit: About, Hide, Quit, copy and paste', () => {
    const menu = appMenuTemplate({ platform: 'darwin', packaged: true, locale: 'en' })!
    expect(menu).toHaveLength(2)
    const all = roles(menu)
    for (const role of ['about', 'hide', 'hideOthers', 'unhide', 'quit', 'undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']) {
      expect(all).toContain(role)
    }
    for (const role of DEV_ONLY) expect(all).not.toContain(role)
    expect(roles([menu[0]!])).toEqual(['about', 'hide', 'hideOthers', 'unhide', 'quit'])
  })

  it('the macOS menu speaks the app language', () => {
    const fr = appMenuTemplate({ platform: 'darwin', packaged: true, locale: 'fr' })!
    const en = appMenuTemplate({ platform: 'darwin', packaged: true, locale: 'en' })!
    const label = (menu: MenuItemConstructorOptions[], role: string) =>
      menu.flatMap((m) => (Array.isArray(m.submenu) ? m.submenu : [])).find((i) => i.role === role)?.label
    expect(fr[1]!.label).toBe('Édition')
    expect(en[1]!.label).toBe('Edit')
    expect(label(fr, 'quit')).toBe('Quitter Quart')
    expect(label(en, 'quit')).toBe('Quit Quart')
    expect(label(fr, 'paste')).toBe('Coller')
    expect(label(en, 'about')).toBe('About Quart')
  })

  it('development builds keep Reload and DevTools on both platforms', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      const all = roles(appMenuTemplate({ platform, packaged: false, locale: 'en' })!)
      expect(all).toContain('reload')
      expect(all).toContain('toggleDevTools')
    }
    expect(roles(appMenuTemplate({ platform: 'darwin', packaged: false, locale: 'en' })!)).toContain('copy')
  })
})
