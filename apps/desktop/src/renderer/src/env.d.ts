/// <reference types="vite/client" />
import type { QuartBridge } from '../../shared/bridge'

declare global {
  interface Window {
    quart: QuartBridge
  }
}
