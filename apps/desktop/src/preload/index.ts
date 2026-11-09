import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { commandChannel, VIEW_CHANNEL, type AppView, type BridgeCommand, type QuartBridge } from '../shared/bridge'

/**
 * `window.quart`: exactly the QuartBridge methods, each one fixed channel. `ipcRenderer` itself
 * never reaches the page, nor does an IPC event object (its `sender` is the ipcRenderer). The
 * main process validates every argument again.
 */
const invoke = (command: BridgeCommand, ...args: unknown[]): Promise<never> =>
  ipcRenderer.invoke(commandChannel(command), ...args) as Promise<never>

const bridge: QuartBridge = {
  getView: () => invoke('getView'),
  onView: (cb) => {
    if (typeof cb !== 'function') throw new TypeError('onView expects a function')
    // The one channel the main process pushes on; only an object payload is passed on.
    const listener = (_event: IpcRendererEvent, view: unknown) => {
      if (view !== null && typeof view === 'object') cb(view as AppView)
    }
    ipcRenderer.on(VIEW_CHANNEL, listener)
    return () => {
      ipcRenderer.removeListener(VIEW_CHANNEL, listener)
    }
  },
  signIn: (email, password) => invoke('signIn', email, password),
  signOut: () => invoke('signOut'),
  start: (projectId, taskId) => invoke('start', projectId, taskId),
  stop: () => invoke('stop'),
  switchTo: (projectId, taskId) => invoke('switchTo', projectId, taskId),
  resolveIdle: (choice) => invoke('resolveIdle', choice),
  deleteScreenshot: (id) => invoke('deleteScreenshot', id),
  setLocale: (locale) => invoke('setLocale', locale),
  dismissNotice: (id) => invoke('dismissNotice', id),
  runNoticeAction: (id) => invoke('runNoticeAction', id),
  setServerUrl: (url) => invoke('setServerUrl', url),
  shotThumb: (id) => invoke('shotThumb', id),
  openWebDashboard: () => invoke('openWebDashboard'),
  windowControl: (action) => invoke('windowControl', action)
}

contextBridge.exposeInMainWorld('quart', bridge)
