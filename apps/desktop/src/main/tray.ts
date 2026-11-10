/**
 * The tray (Windows) / menu-bar (macOS) icon: always shows whether the timer runs. The menu and
 * the words come from `tray-menu.ts` (pure, tested); this file only hands them to Electron.
 *
 * - Left-click opens the window (Windows); the menu opens on right-click, or on click on macOS.
 * - The icon follows the state: the full mark while tracking, the hollow disc otherwise.
 *   Windows gets the variant for its taskbar theme and switches when the theme changes
 *   (`setTaskbarDark`, which index.ts feeds from the registry: see os/taskbar-theme.ts); macOS
 *   uses template images and shows the elapsed time next to the icon while tracking.
 */
import { join } from 'node:path'
import { app, Menu, nativeImage, nativeTheme, Tray, type MenuItemConstructorOptions } from 'electron'
import type { Platform } from '@quart/shared'
import type { AppView } from '../shared/bridge'
import { buildTrayMenuModel, lastProject, trayIconFile, trayStatus, type TrayItem } from './tray-menu'

export interface TrayActions {
  showWindow(): void
  start(projectId: string, taskId: string | null): Promise<void>
  stop(): Promise<void>
  /** Stops the timer, then quits. */
  stopAndQuit(): Promise<void>
  quit(): void
}

/** Checks often enough for the minute in the labels and the macOS title to turn on time. */
const REFRESH_MS = 5000

/** resources/icons: next to the app in development, in the app's resources once packaged. */
export function iconsDir(): string {
  return app.isPackaged ? join(process.resourcesPath, 'icons') : join(app.getAppPath(), 'resources', 'icons')
}

export class QuartTray {
  private readonly tray: Tray
  private view: AppView | null = null
  private iconFile = ''
  private menuKey = ''
  private tooltip = ''
  private title = ''
  /** Electron's value is only right at launch on Windows; index.ts keeps this one current. */
  private darkTaskbar = nativeTheme.shouldUseDarkColorsForSystemIntegratedUI
  private readonly timer: ReturnType<typeof setInterval>
  private readonly onTheme = () => this.refresh()

  constructor(
    private readonly platform: Platform,
    private readonly actions: TrayActions,
  ) {
    this.iconFile = trayIconFile('signedOut', platform, this.darkTaskbar)
    this.tray = new Tray(this.image(this.iconFile))
    if (platform === 'windows') this.tray.on('click', () => actions.showWindow())
    nativeTheme.on('updated', this.onTheme)
    this.timer = setInterval(() => this.refresh(), REFRESH_MS)
  }

  update(view: AppView): void {
    this.view = view
    this.refresh()
  }

  /** The Windows taskbar switched between light and dark. */
  setTaskbarDark(dark: boolean): void {
    if (dark === this.darkTaskbar) return
    this.darkTaskbar = dark
    this.refresh()
  }

  destroy(): void {
    clearInterval(this.timer)
    nativeTheme.removeListener('updated', this.onTheme)
    this.tray.destroy()
  }

  private image(file: string): Electron.NativeImage {
    // Electron picks the @1.25x / @1.5x / @2x files next to it for scaled displays.
    const path = join(iconsDir(), file)
    const img = nativeImage.createFromPath(path)
    // A missing file gives an empty image, an invisible icon, and no error: say so.
    if (img.isEmpty()) console.error(`Tray icon not found: ${path}`)
    if (this.platform === 'macos') img.setTemplateImage(true)
    return img
  }

  private refresh(): void {
    const view = this.view
    if (!view || this.tray.isDestroyed()) return
    const now = new Date()
    const status = trayStatus(view, view.locale, now)

    const file = trayIconFile(status.state, this.platform, this.darkTaskbar)
    if (file !== this.iconFile) {
      this.iconFile = file
      this.tray.setImage(this.image(file))
    }
    if (status.tooltip !== this.tooltip) {
      this.tooltip = status.tooltip
      this.tray.setToolTip(status.tooltip)
    }
    if (this.platform === 'macos' && status.title !== this.title) {
      this.title = status.title
      this.tray.setTitle(status.title, { fontType: 'monospacedDigit' })
    }

    const model = buildTrayMenuModel(view, view.locale, now)
    const key = JSON.stringify(model)
    if (key === this.menuKey) return
    this.menuKey = key
    this.tray.setContextMenu(Menu.buildFromTemplate(model.map((item) => this.menuItem(item))))
  }

  private menuItem(item: TrayItem): MenuItemConstructorOptions {
    if (item.type === 'separator') return { type: 'separator' }
    // On Windows "&" marks an access key; a project named "R&D" must show its "&".
    const label = this.platform === 'windows' ? item.label.replace(/&/g, '&&') : item.label
    return { label, enabled: item.enabled, click: () => this.run(item.id) }
  }

  private run(id: string): void {
    const fail = (e: unknown) => console.error(`Tray action ${id} failed`, e)
    switch (id) {
      case 'open':
      case 'signIn':
        this.actions.showWindow()
        return
      case 'stop':
        this.actions.stop().catch(fail)
        return
      case 'start': {
        const last = this.view ? lastProject(this.view) : null
        if (last) this.actions.start(last.id, last.taskId).catch(fail)
        return
      }
      case 'stopAndQuit':
        this.actions.stopAndQuit().catch(fail)
        return
      case 'quit':
        this.actions.quit()
        return
    }
  }
}
