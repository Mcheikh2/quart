const WINDOW_START_S = 30
const WINDOW_END_S = 570
const MIN_GAP_S = 60

/**
 * Random screenshot instants inside one 10-minute block: within
 * [blockStart + 30 s, blockStart + 570 s), at least 60 s apart. Pure: all randomness comes
 * from `rand` (0 <= r < 1; out-of-range values are clamped). Invalid blockStart -> [].
 *
 * Method: n shots need (n-1)*60 s of forced spacing; the remaining slack is shared by n
 * sorted uniform draws, then each shot is pushed out by i*60 s. For n <= 3 the 540 s
 * window always has room; if it ever did not, the spacing shrinks to the maximum possible.
 */
export function planShots(blockStart: Date, count: 0 | 1 | 2 | 3, rand: () => number): Date[] {
  const t0 = blockStart.getTime()
  if (Number.isNaN(t0) || !(count >= 1)) return []
  const window = WINDOW_END_S - WINDOW_START_S
  const gap = Math.min(MIN_GAP_S, window / Math.max(1, count - 1))
  const slack = Math.max(0, window - (count - 1) * gap)
  const draws: number[] = []
  for (let i = 0; i < count; i++) {
    const r = rand()
    draws.push(Math.min(0.999999, Math.max(0, Number.isFinite(r) ? r : 0)))
  }
  draws.sort((a, b) => a - b)
  return draws.map((r, i) => new Date(t0 + Math.floor((WINDOW_START_S + r * slack + i * gap) * 1000)))
}
