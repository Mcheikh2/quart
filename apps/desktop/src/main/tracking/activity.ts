import { MAX_APPS_PER_BLOCK, type BlockUpload } from '@quart/shared'
import type { InputKind } from '../os/input-hook'

interface Interval {
  from: number
  to: number | null
}

interface AppAcc {
  seconds: number
  title: string | null
}

interface BlockAcc {
  active: Set<number>
  keyboard: Set<number>
  mouse: Set<number>
  idle: Set<number>
  apps: Map<string, AppAcc>
}

const sec = (d: Date): number => Math.floor(d.getTime() / 1000)

/**
 * Per-block activity counters. Pure: the orchestrator feeds it input, idle spans,
 * app samples and timer state; it holds no timers and never sees key content.
 * All times are integer epoch seconds.
 */
export class ActivityAccumulator {
  private readonly size: number
  private readonly intervals: Interval[] = []
  private readonly blocks = new Map<number, BlockAcc>()
  private latest = 0

  constructor(opts: { blockSeconds: number }) {
    this.size = opts.blockSeconds
  }

  setTracking(on: boolean, at: Date): void {
    const s = sec(at)
    this.latest = Math.max(this.latest, s)
    const open = this.intervals[this.intervals.length - 1]
    if (on && !(open && open.to === null)) this.intervals.push({ from: s, to: null })
    else if (!on && open && open.to === null) open.to = Math.max(s, open.from)
  }

  onInput(kind: InputKind, at: Date): void {
    const s = sec(at)
    this.latest = Math.max(this.latest, s)
    if (!this.isTracked(s)) return
    const b = this.block(s)
    b.active.add(s)
    if (kind === 'keyboard') b.keyboard.add(s)
    else b.mouse.add(s)
  }

  onIdleSpan(from: Date, to: Date): void {
    const end = sec(to)
    this.latest = Math.max(this.latest, end)
    for (let s = sec(from); s < end; s++) if (this.isTracked(s)) this.block(s).idle.add(s)
  }

  onAppSample(s: { app: string; title: string | null }, at: Date, seconds: number): void {
    const end = sec(at)
    this.latest = Math.max(this.latest, end)
    const name = s.app.trim().slice(0, 2048)
    if (!name) return
    for (let t = end - Math.max(0, Math.floor(seconds)); t < end; t++) {
      if (!this.isTracked(t)) continue
      const b = this.block(t)
      const acc = b.apps.get(name) ?? { seconds: 0, title: null }
      acc.seconds += 1
      if (s.title) acc.title = s.title.slice(0, 1024)
      b.apps.set(name, acc)
    }
  }

  flush(blockStart: Date, entryId: string, until: Date): BlockUpload | null {
    const start = sec(blockStart)
    const end = Math.min(sec(until), start + this.size)
    const acc = this.blocks.get(start)
    this.blocks.delete(start)
    let tracked = 0
    for (const iv of this.intervals) {
      const lo = Math.max(iv.from, start)
      const hi = Math.min(iv.to ?? end, end)
      if (hi > lo) tracked += hi - lo
    }
    if (tracked === 0) return null
    const count = (set: Set<number> | undefined): number => {
      let n = 0
      if (set) for (const s of set) if (s < end) n++
      return n
    }
    const apps = [...(acc?.apps ?? [])]
      .sort((a, b) => b[1].seconds - a[1].seconds)
      .slice(0, MAX_APPS_PER_BLOCK)
      .map(([name, a]) => ({
        kind: 'app' as const,
        name,
        ...(a.title ? { title: a.title } : {}),
        seconds: Math.min(a.seconds, this.size),
      }))
    return {
      entryId,
      blockStart: new Date(start * 1000).toISOString(),
      trackedSeconds: tracked,
      activeSeconds: count(acc?.active),
      keyboardSeconds: count(acc?.keyboard),
      mouseSeconds: count(acc?.mouse),
      idleSeconds: count(acc?.idle),
      apps,
    }
  }

  openBlockStarts(): Date[] {
    const starts = new Set(this.blocks.keys())
    for (const iv of this.intervals) {
      const last = Math.max(iv.to === null ? this.latest : iv.to - 1, iv.from)
      for (let b = this.blockOf(iv.from); b <= last; b += this.size) starts.add(b)
    }
    return [...starts].sort((a, b) => a - b).map((s) => new Date(s * 1000))
  }

  private blockOf(s: number): number {
    return s - (((s % this.size) + this.size) % this.size)
  }

  private block(s: number): BlockAcc {
    const k = this.blockOf(s)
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
