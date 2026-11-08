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
    // a partial flush is a cumulative snapshot: nothing is deleted
    expect(a.flush(B0, E1, at(10))!.activeSeconds).toBe(2)
  })

  it('cumulative across stop and restart in one slot; complete flush frees the block', () => {
    const a = mk()
    a.setTracking(true, at(0))
    for (let s = 0; s < 200; s++) a.onInput('keyboard', at(s))
    a.onAppSample({ app: 'Code', title: null }, at(200), 200)
    a.setTracking(false, at(200))
    const b1 = a.flush(B0, E1, at(200))!
    expect(b1).toMatchObject({ trackedSeconds: 200, activeSeconds: 200 })
    a.setTracking(true, at(300))
    a.onInput('mouse', at(350))
    a.onAppSample({ app: 'Code', title: null }, at(600), 300)
    const b2 = a.flush(B0, E1, at(600))!
    expect(b2).toMatchObject({ trackedSeconds: 500, activeSeconds: 201, keyboardSeconds: 200, mouseSeconds: 1 })
    expect(b2.apps[0]).toMatchObject({ name: 'Code', seconds: 500 })
    expect(blockUploadSchema.safeParse(b2).success).toBe(true)
    expect(a.flush(B0, E1, at(600))).toBeNull()
  })

  it('openBlockStarts forgets completely flushed blocks', () => {
    const a = mk()
    a.setTracking(true, at(0))
    for (let s = 0; s < 1200; s++) a.onInput('mouse', at(s))
    expect(a.openBlockStarts()).toHaveLength(2)
    expect(a.flush(B0, E1, at(1200))!.activeSeconds).toBe(600)
    expect(a.flush(at(600), E1, at(1200))!.activeSeconds).toBe(600)
    a.setTracking(false, at(1200))
    expect(a.openBlockStarts()).toEqual([])
    expect(a.flush(B0, E1, at(1200))).toBeNull()
    expect(a.flush(at(600), E1, at(1200))).toBeNull()
  })

  it('stays schema-valid after a past stop, idle before a past stop, backwards restart, overlapping apps', () => {
    const ok = (b: ReturnType<ActivityAccumulator['flush']>) => {
      expect(blockUploadSchema.safeParse(b).success).toBe(true)
      expect(b!.apps.every((x) => x.seconds <= b!.trackedSeconds)).toBe(true)
      expect(b!.apps.reduce((n, x) => n + x.seconds, 0)).toBeLessThanOrEqual(b!.trackedSeconds)
    }
    // stop in the past at idleSince
    let a = mk()
    a.setTracking(true, at(0))
    for (let s = 0; s < 101; s++) a.onInput('keyboard', at(s))
    a.onAppSample({ app: 'Code', title: null }, at(300), 300)
    a.setTracking(false, at(100))
    let b = a.flush(B0, E1, at(300))!
    expect(b).toMatchObject({ trackedSeconds: 100, activeSeconds: 100 })
    ok(b)
    expect(b.apps[0]!.seconds).toBe(100)
    // idle span recorded before a past stop
    a = mk()
    a.setTracking(true, at(0))
    a.onIdleSpan(at(0), at(400))
    a.setTracking(false, at(60))
    b = a.flush(B0, E1, at(600))!
    expect(b.idleSeconds).toBe(60)
    ok(b)
    // restart earlier than the previous stop
    a = mk()
    a.setTracking(true, at(0))
    a.setTracking(false, at(500))
    a.setTracking(true, at(100))
    a.setTracking(false, at(600))
    b = a.flush(B0, E1, at(600))!
    expect(b.trackedSeconds).toBe(600)
    ok(b)
    // overlapping app samples
    a = mk()
    a.setTracking(true, at(0))
    a.onAppSample({ app: 'A', title: null }, at(100), 100)
    a.onAppSample({ app: 'B', title: null }, at(100), 100)
    b = a.flush(B0, E1, at(100))!
    ok(b)
    expect(b.apps).toEqual([{ kind: 'app', name: 'B', seconds: 100 }])
  })

  it('bounds per-second loops on absurd input', () => {
    const a = mk()
    a.setTracking(true, at(0))
    a.onAppSample({ app: 'Code', title: null }, at(600), Infinity)
    a.onAppSample({ app: 'X', title: null }, at(600), Number.NaN)
    a.onIdleSpan(new Date(0), at(600))
    const b = a.flush(B0, E1, at(600))!
    expect(b.apps).toEqual([{ kind: 'app', name: 'Code', seconds: 600 }])
    expect(b.idleSeconds).toBe(600)
    expect(blockUploadSchema.safeParse(b).success).toBe(true)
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
    expect(b.idleSeconds).toBe(0)
    expect(b.apps).toEqual([])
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
    for (let i = 0; i < 120; i++) a.onAppSample({ app: `app${i}`, title: null }, at(i + 1), 1)
    a.onAppSample({ app: 'big', title: 'Doc' }, at(130), 10)
    a.onAppSample({ app: 'big', title: 'Doc2' }, at(135), 5)
    const b = a.flush(B0, E1, at(140))!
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
    const fake = { on: (e: string, h: (...a: unknown[]) => void) => void handlers.set(e, h), removeListener() {}, start() {}, stop() {} }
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

describe('uiohook adapter lifecycle', () => {
  const make = (startThrows = false) => {
    const handlers = new Map<string, (...a: unknown[]) => void>()
    const fake = {
      on: (e: string, h: (...a: unknown[]) => void) => void handlers.set(e, h),
      removeListener: (e: string) => void handlers.delete(e),
      start: () => {
        if (startThrows) throw new Error('hook failed')
      },
      stop: () => {},
    }
    return { handlers, fake }
  }
  it('removes listeners on stop so nothing arrives afterwards', () => {
    const { handlers, fake } = make()
    const hook = createUiohookInputHook(() => fake, () => new Date())
    const calls: unknown[] = []
    hook.start((k) => calls.push(k))
    expect(handlers.size).toBe(5)
    const keydown = handlers.get('keydown')!
    hook.stop()
    expect(handlers.size).toBe(0)
    keydown()
    expect(calls).toEqual([])
  })
  it('undoes registrations if start throws', () => {
    const { handlers, fake } = make(true)
    const hook = createUiohookInputHook(() => fake)
    expect(() => hook.start(() => {})).toThrow('hook failed')
    expect(handlers.size).toBe(0)
  })
})

describe('ActivityAccumulator empty intervals and invalid dates', () => {
  const fullBlocksAfter = (a: ActivityAccumulator, from: number) => {
    a.setTracking(true, at(from))
    for (let i = 0; i < 6; i++) a.onInput('mouse', at(from + i * 600))
    a.setTracking(false, at(from + 6 * 600))
    for (let i = 0; i < 6; i++) expect(a.flush(at(from + i * 600), E1, at(from + 6 * 600))).not.toBeNull()
  }
  const intervalCount = (a: ActivityAccumulator) => (a as unknown as { intervals: unknown[] }).intervals.length

  it('start and stop in the same second leaves no open block and pruning resumes', () => {
    const a = mk()
    a.setTracking(true, at(5.2))
    a.setTracking(false, at(5.8))
    expect(a.openBlockStarts()).toEqual([])
    fullBlocksAfter(a, 600)
    expect(a.openBlockStarts()).toEqual([])
    expect(intervalCount(a)).toBe(0)
  })

  it('a past stop before the start leaves no open block and pruning resumes', () => {
    const a = mk()
    a.setTracking(true, at(100))
    a.setTracking(false, at(40))
    expect(a.openBlockStarts()).toEqual([])
    fullBlocksAfter(a, 1200)
    expect(a.openBlockStarts()).toEqual([])
    expect(intervalCount(a)).toBe(0)
  })

  it('ignores invalid dates and keeps working', () => {
    const a = mk()
    const bad = new Date(Number.NaN)
    a.setTracking(true, bad)
    expect(a.openBlockStarts()).toEqual([])
    a.setTracking(true, at(0))
    a.setTracking(false, bad)
    a.onInput('mouse', bad)
    a.onIdleSpan(bad, at(10))
    a.onAppSample({ app: 'X', title: null }, bad, 5)
    expect(a.flush(bad, E1, at(10))).toBeNull()
    a.setTracking(false, at(50))
    a.setTracking(true, at(60))
    a.setTracking(false, at(100))
    const b = a.flush(B0, E1, at(600))!
    expect(b.trackedSeconds).toBe(90)
    expect(blockUploadSchema.safeParse(b).success).toBe(true)
  })
})
