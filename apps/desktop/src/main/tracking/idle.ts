/** What the person chose when asked about an idle span. */
export type IdleResolution = 'keep' | 'discard_continue' | 'discard_stop'

const valid = (d: Date): boolean => !Number.isNaN(d.getTime())
const DEFAULT_MINUTES = 5
const MIN_MINUTES = 1
const MAX_MINUTES = 60

/**
 * Pure idle detector: no timers. The orchestrator calls onInput() on every key/mouse
 * event and check(now) periodically. Idle once there has been no input for idleMinutes;
 * idleSince is the last input (or the reset time if none yet). Once idle is reported the
 * same idleSince is returned until onInput or reset.
 */
export class IdleDetector {
  private minutes = DEFAULT_MINUTES
  private last: Date | null = null
  private reported: Date | null = null

  constructor(opts: { idleMinutes: number }) {
    this.setIdleMinutes(opts.idleMinutes)
  }

  /** Clamped to 1-60; NaN is ignored. Applies on the next check(). */
  setIdleMinutes(n: number): void {
    if (Number.isNaN(n)) return
    this.minutes = Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, n))
  }

  onInput(at: Date): void {
    if (!valid(at)) return
    this.reported = null
    if (!this.last || at.getTime() > this.last.getTime()) this.last = at
  }

  /** Start counting from `at` (tracking started/resumed, or the idle prompt was resolved). */
  reset(at: Date): void {
    if (!valid(at)) return
    this.last = at
    this.reported = null
  }

  lastInputAt(): Date | null {
    return this.last
  }

  check(at: Date): { idleSince: Date } | null {
    if (!valid(at)) return null
    if (this.reported) return { idleSince: this.reported }
    if (!this.last) return null
    if (at.getTime() - this.last.getTime() >= this.minutes * 60_000) {
      this.reported = this.last
      return { idleSince: this.last }
    }
    return null
  }
}
