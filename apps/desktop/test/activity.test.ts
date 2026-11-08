import { describe, expect, it } from 'vitest'
import { blockUploadSchema, MAX_APPS_PER_BLOCK } from '@quart/shared'
import { ActivityAccumulator } from '../src/main/tracking/activity'
import { createUiohookInputHook, type InputKind } from '../src/main/os/input-hook'

const E1 = '11111111-1111-4111-8111-111111111111'
const B0 = new Date('2026-11-08T09:00:00.000Z')
const at = (s: number) => new Date(B0.getTime() + s * 1000)
const mk = () => new ActivityAccumulator({ blockSeconds: 600 })

describe('ActivityAccumulator', () => {
  it('counts active, keyboard and mouse seconds once per second', () => {
    const a = mk()
    a.setTracking(true, at(0))
    a.onInput('keyboard', at(1.1))
    a.onInput('keyboard', at(1.9))
    a.onInput('mouse', at(1.5))
    a.onInput('mouse', at(3))
    const b = a.flush(B0, E1, at(10))!
    expect(b.trackedSeconds).toBe(10)
    expect(b.keyboardSeconds).toBe(1)
    expect(b.mouseSeconds).toBe(2)
    expect(b.activeSeconds).toBe(2)
    expect(a.flush(B0, E1, at(10))!.activeSeconds).toBe(0)
  })

  it('nothing is recorded while tracking is off', () => {
    const a = mk()
    a.onInput('keyboard', at(1))
    a.onIdleSpan(at(2), at(5))
    a.onAppSample({ app: 'Code', title: null }, at(6), 5)
    expect(a.openBlockStarts()).toEqual([])
    expect(a.flush(B0, E1, at(600))).toBeNull()
    a.setTracking(true, at(10))
    a.setTracking(false, at(20))
    a.onInput('mouse', at(25))
    const b = a.flush(B0, E1, at(600))!
    expect(b.trackedSeconds).toBe(10)
    expect(b.mouseSeconds).toBe(0)
  })

  it('tracked seconds stop at the stop instant mid-block', () => {
    const a = mk()
    a.setTracking(true, at(100))
    a.setTracking(false, at(250))
    a.setTracking(true, at(300))
    a.setTracking(false, at(310))
    expect(a.flush(B0, E1, at(600))!.trackedSeconds).toBe(160)
  })

  it('idle span counted as idle seconds', () => {
    const a = mk()
    a.setTracking(true, at(0))
    a.onIdleSpan(at(10), at(40))
    const b = a.flush(B0, E1, at(100))!
    expect(b.idleSeconds).toBe(30)
    expect(b.trackedSeconds).toBe(100)
  })

  it('splits spans across block boundaries and clamps until to the block end', () => {
    const a = mk()
    a.setTracking(true, at(590))
    a.onAppSample({ app: 'Code', title: null }, at(610), 20)
    expect(a.openBlockStarts().map((d) => d.toISOString())).toEqual([
      '2026-11-08T09:00:00.000Z',
      '2026-11-08T09:10:00.000Z',
    ])
    const b1 = a.flush(B0, E1, at(5000))!
    expect(b1.trackedSeconds).toBe(10)
    expect(b1.apps).toEqual([{ kind: 'app', name: 'Code', seconds: 10 }])
    const b2 = a.flush(at(600), E1, at(630))!
    expect(b2.trackedSeconds).toBe(30)
    expect(b2.apps[0]!.seconds).toBe(10)
  })

  it('apps summed and capped at 100 largest', () => {
    const a = mk()
    a.setTracking(true, at(0))
    for (let i = 0; i < 120; i++) a.onAppSample({ app: `app${i}`, title: null }, at(1), 1)
    a.onAppSample({ app: 'big', title: 'Doc' }, at(11), 10)
    a.onAppSample({ app: 'big', title: 'Doc2' }, at(16), 5)
    const b = a.flush(B0, E1, at(20))!
    expect(b.apps).toHaveLength(MAX_APPS_PER_BLOCK)
    expect(b.apps[0]).toMatchObject({ name: 'big', seconds: 15, kind: 'app', title: 'Doc2' })
  })

  it('flush output passes blockUploadSchema', () => {
    const a = mk()
    a.setTracking(true, at(0))
    a.onInput('keyboard', at(1))
    a.onIdleSpan(at(5), at(9))
    a.onAppSample({ app: 'Code', title: null }, at(20), 20)
    const b = a.flush(B0, E1, at(600))!
    expect(blockUploadSchema.safeParse(b).success).toBe(true)
    expect(b.blockStart).toBe(B0.toISOString())
  })
})

describe('uiohook adapter', () => {
  it('forwards only the kind', () => {
    const handlers = new Map<string, (...a: unknown[]) => void>()
    const fake = {
      on: (e: string, h: (...a: unknown[]) => void) => void handlers.set(e, h),
      removeListener: (e: string) => void handlers.delete(e),
      start: () => {},
      stop: () => {},
    }
    let now = new Date('2026-11-08T09:00:00.000Z')
    const hook = createUiohookInputHook(() => fake, () => now)
    const calls: unknown[][] = []
    hook.start((...args) => calls.push(args))
    handlers.get('keydown')!({ keycode: 30, keychar: 97, rawcode: 65 })
    now = new Date(now.getTime() + 1500)
    handlers.get('mousedown')!({ x: 10, y: 20, button: 1 })
    expect(calls).toEqual([
      ['keyboard', new Date('2026-11-08T09:00:00.000Z')],
      ['mouse', new Date('2026-11-08T09:00:01.500Z')],
    ])
    for (const c of calls) expect(c).toHaveLength(2)
  })

  it('coalesces mousemove floods to one per second per kind', () => {
    const handlers = new Map<string, (...a: unknown[]) => void>()
    const fake = { on: (e: string, h: (...a: unknown[]) => void) => void handlers.set(e, h), start() {}, stop() {} }
    let ms = Date.parse('2026-11-08T09:00:00.000Z')
    const hook = createUiohookInputHook(() => fake, () => new Date(ms))
    const kinds: InputKind[] = []
    hook.start((k) => kinds.push(k))
    for (let i = 0; i < 50; i++) { ms += 10; handlers.get('mousemove')!({ x: i, y: i }) }
    handlers.get('keyup')!({ keycode: 1 })
    expect(kinds).toEqual(['mouse', 'keyboard'])
    ms += 1000
    handlers.get('wheel')!({})
    expect(kinds).toEqual(['mouse', 'keyboard', 'mouse'])
  })
})
