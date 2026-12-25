/**
 * Where the window gets its bridge and its clock: the app's (bridge.ts) and the system time. The dev
 * harness (harness.tsx, served by the Vite dev server only, never built into the app) swaps
 * them for fixtures so every state can be shown and compared with the mockups.
 */
import { appBridge, type QuartBridge } from './bridge'

let bridge: QuartBridge | null = null
let fixedNow: Date | null = null
let devControls = true

export function quart(): QuartBridge {
  return bridge ?? appBridge
}

export function currentTime(): Date {
  return fixedNow ? new Date(fixedNow) : new Date()
}

/**
 * Whether a development build shows its own controls ("Avancé"). Callers also test
 * `import.meta.env.DEV` themselves, so a production build drops those controls entirely; the
 * harness turns them off to show the window as a packaged build draws it.
 */
export function showsDevControls(): boolean {
  return devControls
}

/** Dev harness only. */
export function setRuntime(opts: { bridge?: QuartBridge; now?: Date; devControls?: boolean }): void {
  if (opts.bridge) bridge = opts.bridge
  if (opts.now) fixedNow = opts.now
  if (opts.devControls !== undefined) devControls = opts.devControls
}
