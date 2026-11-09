/**
 * Where the window gets its bridge and its clock: `window.quart` and the system time. The dev
 * harness (harness.tsx, served by the Vite dev server only, never built into the app) swaps
 * them for fixtures so every state can be shown and compared with the mockups.
 */
import type { QuartBridge } from '../../shared/bridge'

let bridge: QuartBridge | null = null
let fixedNow: Date | null = null

export function quart(): QuartBridge {
  return bridge ?? window.quart
}

export function currentTime(): Date {
  return fixedNow ? new Date(fixedNow) : new Date()
}

/** Dev harness only. */
export function setRuntime(opts: { bridge?: QuartBridge; now?: Date }): void {
  if (opts.bridge) bridge = opts.bridge
  if (opts.now) fixedNow = opts.now
}
