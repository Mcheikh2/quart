import { contextBridge } from 'electron'

const api = { version: '0.1.0' } as const

contextBridge.exposeInMainWorld('quart', api)

export type QuartApi = typeof api
