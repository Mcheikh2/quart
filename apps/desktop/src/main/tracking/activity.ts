import { MAX_APPS_PER_BLOCK, type BlockUpload } from '@quart/shared'
import type { InputKind } from '../os/input-hook'

interface Interval {
  from: number
  to: number | null
}

interface BlockAcc {
  active: Set<number>
  keyboard: Set<number>
  mouse: Set<number>
  idle: Set<number>
  /** One app per second, the last sample wins. */
  apps: Map<number, { app: string; title: string | null }>
}

const valid = (d: Date): boolean => !Number.isNaN(d.getTime())
const sec = (d: Date): number => Math.floor(d.getTime() / 1000)
/** Idle spans longer than this are clamped to their last day. */
const MAX_SPAN_SECONDS = 86400

/**
 * Per-block activity counters. Pure: the orchestrator feeds it input, idle spans,
 * app samples and timer state; it holds no timers and never sees key content.
 * All times are integer epoch seconds. Tracked time is a list of
 * non-overlapping [from, to) intervals; every counter only counts seconds inside it.
 *
 * flush() is a cumulative snapshot while a block is incomplete (until < blockStart+600)
 * and deletes nothing. A flush that covers the whole block marks it done and frees it.
 */
export class ActivityAccumulator {
  private readonly size: number
  private intervals: Interval[] = []
  private lastTo = Number.NEGATIVE_INFINITY
  private readonly blocks = new Map<number, BlockAcc>()
  private readonly done = new Set<number>()
  private latest = 0

  constructor(opts: { blockSeconds: number }) {
    this.size = opts.blockSeconds
  }

  setTracking(on: boolean, at: Date): void {
    if (!valid(at)) return
    const s = sec(at)
    this.latest = Math.max(this.latest, s)
    const open = this.intervals[this.intervals.length - 1]
    const isOpen = open !== undefined && open.to === null
    if (on && !isOpen) {
      this.intervals.push({ from: Math.max(s, this.lastTo), to: null })
    } else if (!on && isOpen) {
      open.to = Math.max(s, open.from)
      this.lastTo = open.to
      // A zero-length interval holds no time; drop it.
      if (open.to === open.from) this.intervals.pop()
    }
    this.prune()
  }

  onInput(kind: InputKind, at: Date): void {
    if (!valid(at)) return
    const s = sec(at)
    this.latest = Math.max(this.latest, s)
    if (!this.isTracked(s)) return
    const b = this.block(s)
    if (!b) return
    b.active.add(s)
    if (kind === 'keyboard') b.keyboard.add(s)
    else b.mouse.add(s)
  }

  onIdleSpan(from: Date, to: Date): void {
    if (!valid(from) || !valid(to)) return
    const end = sec(to)
    this.latest = Math.max(this.latest, end)
    const start = Math.max(sec(from), end - MAX_SPAN_SECONDS)
    for (const iv of this.intervals) {
      const lo = Math.max(iv.from, start)
      const hi = Math.min(iv.to ?? end, end)
      for (let s = lo; s < hi; s++) this.block(s)?.idle.add(s)
    }
  }

  onAppSample(s: { app: string; title: string | null }, at: Date, seconds: number): void {
    if (!valid(at)) return
    const end = sec(at)
    this.latest = Math.max(this.latest, end)
    const name = s.app.trim().slice(0, 2048)
    const n = Number.isNaN(seconds) ? 0 : Math.min(Math.max(0, Math.floor(seconds)), this.size)
    if (!name || n === 0) return
    const title = s.title ? s.title.slice(0, 1024) : null
    for (let t = end - n; t < end; t++) {
      if (this.isTracked(t)) this.block(t)?.apps.set(t, { app: name, title })
    }
  }

  flush(blockStart: Date, entryId: string, until: Date): BlockUpload | null {
    if (!valid(blockStart) || !valid(until)) return null
    const start = sec(blockStart)
    if (this.done.has(start)) return null
    const end = Math.min(sec(until), start + this.size)
    const complete = end >= start + this.size
    const acc = this.blocks.get(start)
    const tracked = this.trackedIn(start, end)
    if (tracked === 0) return null
    const count = (set: Set<number> | undefined): number => {
      let n = 0
      if (set) for (const s of set) if (s < end && this.isTracked(s)) n++
      return n
    }
    const perApp = new Map<string, { seconds: number; title: string | null; at: number }>()
    if (acc) {
      for (const [s, a] of acc.apps) {
        if (s >= end || !this.isTracked(s)) continue
        const e = perApp.get(a.app) ?? { seconds: 0, title: null, at: -1 }
        e.seconds += 1
        if (a.title && s >= e.at) {
          e.title = a.title
          e.at = s
        }
        perApp.set(a.app, e)
      }
    }
    const apps = [...perApp]
      .sort((a, b) => b[1].seconds - a[1].seconds)
      .slice(0, MAX_APPS_PER_BLOCK)
      .map(([name, a]) => ({
        kind: 'app' as const,
        name,
        ...(a.title ? { title: a.title } : {}),
        seconds: a.seconds,
      }))
    const out: BlockUpload = {
      entryId,
      blockStart: new Date(start * 1000).toISOString(),
      trackedSeconds: tracked,
      activeSeconds: count(acc?.active),
      keyboardSeconds: count(acc?.keyboard),
      mouseSeconds: count(acc?.mouse),
      idleSeconds: count(acc?.idle),
      apps,
    }
    if (complete) {
      this.done.add(start)
      this.blocks.delete(start)
      this.prune()
    }
    return out
  }

  /** Blocks with tracked time that have not been completely flushed, ascending. */
  openBlockStarts(): Date[] {
    return this.openStarts().map((s) => new Date(s * 1000))
  }

  private openStarts(): number[] {
    const starts = new Set<number>()
    for (const iv of this.intervals) {
      if (iv.to !== null && iv.to <= iv.from) continue
      const last = Math.max(iv.to === null ? this.latest : iv.to - 1, iv.from)
      for (let b = this.blockOf(iv.from); b <= last; b += this.size) {
        if (!this.done.has(b)) starts.add(b)
      }
    }
    return [...starts].sort((a, b) => a - b)
  }

  /** Drop closed intervals and data older than the oldest block that is not done. */
  private prune(): void {
    const oldest = this.openStarts()[0] ?? Number.POSITIVE_INFINITY
    this.intervals = this.intervals.filter((iv) => iv.to === null || (iv.to > iv.from && iv.to > oldest))
    for (const k of this.blocks.keys()) if (k < oldest) this.blocks.delete(k)
    // Nothing can be tracked before the first remaining interval (or the last stop), so older done marks are dead.
    const floor = this.intervals[0]?.from ?? (Number.isFinite(this.lastTo) ? this.lastTo : 0)
    const floorBlock = this.blockOf(floor)
    for (const k of this.done) if (k < floorBlock) this.done.delete(k)
  }

  private trackedIn(start: number, end: number): number {
    let n = 0
    for (const iv of this.intervals) {
      const lo = Math.max(iv.from, start)
      const hi = Math.min(iv.to ?? end, end)
      if (hi > lo) n += hi - lo
    }
    return n
  }

  private blockOf(s: number): number {
    return s - (((s % this.size) + this.size) % this.size)
  }

  /** Accumulator of the block holding second s, or undefined if that block is done. */
  private block(s: number): BlockAcc | undefined {
    const k = this.blockOf(s)
    if (this.done.has(k)) return undefined
    let b = this.blocks.get(k)
    if (!b) {
      b = { active: new Set(), keyboard: new Set(), mouse: new Set(), idle: new Set(), apps: new Map() }
      this.blocks.set(k, b)
    }
    return b
  }

  private isTracked(s: number): boolean {
    return this.intervals.some((iv) => s >= iv.from && (iv.to === null || s < iv.to))
  }
}
