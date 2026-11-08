import { createRequire } from 'node:module'

export type InputKind = 'keyboard' | 'mouse'

export interface InputHook {
  start(onInput: (kind: InputKind, at: Date) => void): void
  stop(): void
}

/** The slice of uiohook-napi we use. Handlers are registered with zero parameters. */
export interface UiohookLike {
  on(event: string, handler: () => void): unknown
  removeListener(event: string, handler: () => void): unknown
  start(): void
  stop(): void
}

const EVENTS: ReadonlyArray<readonly [string, InputKind]> = [
  ['keydown', 'keyboard'],
  ['keyup', 'keyboard'],
  ['mousedown', 'mouse'],
  ['mousemove', 'mouse'],
  ['wheel', 'mouse'],
]

/**
 * Privacy: handlers take no arguments, so event data (key codes, characters,
 * positions) is never read. Only the kind and the time reach the caller,
 * at most once per second per kind.
 */
export function createUiohookInputHook(
  factory: () => UiohookLike,
  now: () => Date = () => new Date(),
): InputHook {
  let hook: UiohookLike | null = null
  let registered: Array<[string, () => void]> = []
  let live = { on: false }
  return {
    start(onInput) {
      if (hook) return
      const h = factory()
      const lastSecond: Record<InputKind, number> = { keyboard: -1, mouse: -1 }
      live = { on: true }
      const mine = live
      registered = EVENTS.map(([event, kind]) => {
        const handler = (): void => {
          if (!mine.on) return
          const at = now()
          const s = Math.floor(at.getTime() / 1000)
          if (s === lastSecond[kind]) return
          lastSecond[kind] = s
          onInput(kind, at)
        }
        h.on(event, handler)
        return [event, handler] as [string, () => void]
      })
      try {
        h.start()
      } catch (err) {
        mine.on = false
        for (const [event, handler] of registered) h.removeListener(event, handler)
        registered = []
        throw err
      }
      hook = h
    },
    stop() {
      if (!hook) return
      live.on = false
      for (const [event, handler] of registered) hook.removeListener(event, handler)
      hook.stop()
      hook = null
      registered = []
    },
  }
}

/** Real hook; uiohook-napi is loaded lazily so tests never touch the native module. */
export function createInputHook(): InputHook {
  return createUiohookInputHook(() => {
    const mod = createRequire(import.meta.url)('uiohook-napi') as { uIOhook: UiohookLike }
    return mod.uIOhook
  })
}
