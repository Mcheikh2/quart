import { app, BrowserWindow } from 'electron'
import { createSecureWindow, loadRenderer } from './windows/secure-window'

const smoke = process.argv.includes('--smoke')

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
  void app.whenReady().then(() => {
    createWindow()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}
