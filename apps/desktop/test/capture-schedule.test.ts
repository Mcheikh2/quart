import { describe, expect, it } from 'vitest'
import { planShots } from '../src/main/capture/schedule'

const start = new Date(Date.UTC(2026, 0, 1, 10, 0, 0))
const seeded = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296
  return seed / 4294967296
}

describe('planShots', () => {
  it('respects count, window and 60 s spacing', () => {
    for (let seed = 1; seed <= 200; seed++) {
      for (const count of [0, 1, 2, 3] as const) {
        const shots = planShots(start, count, seeded(seed))
        expect(shots).toHaveLength(count)
        shots.forEach((s, i) => {
          const off = (s.getTime() - start.getTime()) / 1000
          expect(off).toBeGreaterThanOrEqual(30)
          expect(off).toBeLessThan(570)
          if (i > 0) expect(s.getTime() - shots[i - 1]!.getTime()).toBeGreaterThanOrEqual(60_000)
        })
      }
    }
  })
  it('handles extreme rand values', () => {
    for (const r of [0, 0.999999999, 1]) expect(planShots(start, 3, () => r)).toHaveLength(3)
    const hi = planShots(start, 3, () => 1)
    expect(hi[2]!.getTime() - start.getTime()).toBeLessThan(570_000)
  })
  it('is deterministic and ignores invalid blockStart', () => {
    expect(planShots(start, 2, seeded(7))).toEqual(planShots(start, 2, seeded(7)))
    expect(planShots(new Date(NaN), 2, seeded(7))).toEqual([])
  })
})
