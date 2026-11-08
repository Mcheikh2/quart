/// <reference types="vite/client" />
import type { QuartApi } from '../../preload'

declare global {
  interface Window {
    quart: QuartApi
  }
}
