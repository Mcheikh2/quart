import { describe, expect, it } from 'vitest'
import { IdleDetector, type IdleResolution } from '../src/main/tracking/idle'

const t = (min: number, sec = 0): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + (min * 60 + sec) * 1000)

describe('IdleDetector', () => {
  it('idle after N minutes without input', () => {
    const d = new IdleDetector({ idleMinutes: 5 })
    d.reset(t(0))
    expect(d.check(t(4, 59))).toBeNull()
    expect(d.check(t(5))).toEqual({ idleSince: t(0) })
  })

  it('input resets idle', () => {
    const d = new IdleDetector({ idleMinutes: 5 })
    d.reset(t(0))
    expect(d.check(t(6))).not.toBeNull()
    d.onInput(t(6, 1))
    expect(d.check(t(7))).toBeNull()
    expect(d.check(t(11, 1))).toEqual({ idleSince: t(6, 1) })
  })

  it('idleSince equals last input', () => {
    const d = new IdleDetector({ idleMinutes: 2 })
    d.reset(t(0))
    d.onInput(t(1))
    d.onInput(t(2))
    expect(d.lastInputAt()).toEqual(t(2))
    expect(d.check(t(10))).toEqual({ idleSince: t(2) })
  })

  it('changing idleMinutes applies immediately', () => {
    const d = new IdleDetector({ idleMinutes: 5 })
    d.reset(t(0))
    expect(d.check(t(3))).toBeNull()
    d.setIdleMinutes(2)
    expect(d.check(t(3))).toEqual({ idleSince: t(0) })
  })

  it('lastInputAt is null before reset and the reset time after', () => {
    const d = new IdleDetector({ idleMinutes: 5 })
    expect(d.lastInputAt()).toBeNull()
    expect(d.check(t(100))).toBeNull()
    d.reset(t(3))
    expect(d.lastInputAt()).toEqual(t(3))
  })

  it('clamps idleMinutes to 1-60 and ignores NaN', () => {
    const d = new IdleDetector({ idleMinutes: 0 })
    d.reset(t(0))
    expect(d.check(t(0, 59))).toBeNull()
    expect(d.check(t(1))).not.toBeNull()
    d.setIdleMinutes(500)
    d.reset(t(0))
    expect(d.check(t(59))).toBeNull()
    expect(d.check(t(60))).not.toBeNull()
    d.setIdleMinutes(Number.NaN)
    d.reset(t(0))
    expect(d.check(t(59))).toBeNull()
    expect(d.check(t(60))).not.toBeNull()
    expect(new IdleDetector({ idleMinutes: Number.NaN }).check(t(0))).toBeNull()
  })

  it('keeps reporting the same idleSince until input or reset', () => {
    const d = new IdleDetector({ idleMinutes: 5 })
    d.reset(t(0))
    const first = d.check(t(5))
    expect(first).toEqual({ idleSince: t(0) })
    expect(d.check(t(30))).toEqual({ idleSince: t(0) })
    d.setIdleMinutes(60)
    expect(d.check(t(31))).toEqual({ idleSince: t(0) })
    d.reset(t(40))
    expect(d.check(t(41))).toBeNull()
  })

  it('ignores invalid Dates everywhere', () => {
    const bad = new Date(Number.NaN)
    const d = new IdleDetector({ idleMinutes: 5 })
    d.reset(bad)
    expect(d.lastInputAt()).toBeNull()
    d.reset(t(0))
    d.onInput(bad)
    expect(d.lastInputAt()).toEqual(t(0))
    expect(d.check(bad)).toBeNull()
    expect(d.check(t(5))).toEqual({ idleSince: t(0) })
  })

  it('IdleResolution has three choices', () => {
    const all: IdleResolution[] = ['keep', 'discard_continue', 'discard_stop']
    expect(all).toHaveLength(3)
  })
})
