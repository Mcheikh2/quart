import { randomUUID } from 'node:crypto'
import * as nodeFs from 'node:fs/promises'
import { dirname } from 'node:path'
import type { EntryDto, EntryUpsert, Platform } from '@quart/shared'
import { QuartApiError, QuartNetworkError } from '../api/errors'
import type { QuartClient } from '../api/client'
import type { Outbox } from '../sync/outbox'
import type { SyncEvent } from '../sync/sync-engine'
import type { Clock } from '../util/clock'

/**
 * What this device is tracking right now.
 *
 * `otherDevice` is set on `stopped` when the local timer was stopped because the server shows
 * the person tracking somewhere else (another device or source), so the UI can say "another
 * device is tracking". It is cleared by the next state change or when reconcile sees nothing
 * running on the server.
 *
 * `pendingStop` is the instant the user stopped `entryId`, kept until the server confirms the
 * stop (`entry_reconciled` with that entry closed) or something new starts. If the stop is
 * dropped and the server's tail of the entry runs on (`running_adopted`), the re-issued stop
 * uses this instant, even after a restart, so paid time is never extended.
 */
export type TimerState =
  | { status: 'stopped'; otherDevice?: boolean; pendingStop?: { entryId: string; at: string } }
  | { status: 'running'; entryId: string; projectId: string; taskId: string | null; startedAt: string }

export interface TimerStore {
  load(): Promise<TimerState>
  save(s: TimerState): Promise<void>
}

export interface TimerDeps {
  outbox: Outbox
  client: Pick<QuartClient, 'running' | 'getEntry' | 'heartbeat'>
  clock: Clock
  store: TimerStore
  newId: () => string
  platform: Platform
}

type Running = Extract<TimerState, { status: 'running' }>

const STOPPED: TimerState = { status: 'stopped' }
const MAX_REMEMBERED_STOPS = 20

/**
 * Owns "what is this device tracking". Every change goes to the durable outbox first (one
 * atomic write for a switch), then the state is persisted, then listeners are told. The sync
 * engine sends the outbox; the orchestrator wakes it and calls `reconcile()` at launch and when
 * the network returns, `heartbeat()` every 60 s, and feeds sync events to `onSyncEvent`.
 * Calls are serialised. Call `load()` once before use.
 */
export class TimerService {
  private current: TimerState = STOPPED
  private readonly listeners = new Set<(s: TimerState) => void>()
  private chain: Promise<unknown> = Promise.resolve()
  /** Entries the user stopped in this session -> the instant, for a re-issued stop. */
  private readonly stops = new Map<string, string>()

  constructor(private readonly deps: TimerDeps) {}

  /** Reads the persisted state (without notifying). */
  async load(): Promise<TimerState> {
    this.current = await this.deps.store.load()
    return this.current
  }

  state(): TimerState {
    return this.current
  }

  onChange(fn: (s: TimerState) => void): () => void {
    this.listeners.add(fn)
    return () => void this.listeners.delete(fn)
  }

  /** Starts tracking; while running this is `switchTo` (the current entry closes at the same instant). */
  start(projectId: string, taskId: string | null): Promise<TimerState> {
    return this.serial(() => this.begin(projectId, taskId))
  }

  /** Stops at `at` (default now). Already stopped: nothing is enqueued. The server clamps at 24 h. */
  stop(at?: Date): Promise<TimerState> {
    return this.serial(async () => {
      const cur = this.current
      if (cur.status !== 'running') return cur
      const endedAt = (at ?? this.deps.clock.now()).toISOString()
      await this.deps.outbox.enqueue(stopOp(cur, endedAt))
      this.remember(cur.entryId, endedAt)
      return this.set({ status: 'stopped', pendingStop: { entryId: cur.entryId, at: endedAt } })
    })
  }

  /** Closes the running entry and opens a new one (new id) at the same instant. */
  switchTo(projectId: string, taskId: string | null): Promise<TimerState> {
    return this.serial(() => this.begin(projectId, taskId))
  }

  /**
   * Compares local state with the server. Any network or unexpected API error keeps the local
   * state. A server entry running elsewhere stops the local timer with `otherDevice`; a local
   * entry closed elsewhere stops it plainly. Entries with changes still queued are left to the
   * sync engine, which reconciles them (`onSyncEvent`).
   */
  reconcile(): Promise<TimerState> {
    return this.serial(async () => {
      const cur = this.current
      let server: EntryDto | null
      try {
        server = (await this.deps.client.running()).entry
      } catch {
        return cur
      }
      if (cur.status === 'running') {
        if (server?.id === cur.entryId) return cur
        if (server !== null) {
          if (this.queued(cur.entryId)) return cur
          return this.set({ status: 'stopped', otherDevice: true })
        }
        try {
          const entry = await this.deps.client.getEntry(cur.entryId)
          return entry.endedAt !== null ? this.set(STOPPED) : cur
        } catch (e) {
          if (e instanceof QuartApiError && e.status === 409 && e.code === 'entry_closed') return this.set(STOPPED)
          // Network error, 404 (not sent yet), 409 overlap (the sync engine resolves it): keep.
          return cur
        }
      }
      if (server !== null) {
        if (this.queued(server.id)) return cur
        return cur.otherDevice ? cur : this.set({ status: 'stopped', otherDevice: true })
      }
      return cur.otherDevice ? this.set(STOPPED) : cur
    })
  }

  /** Posts a heartbeat while running; offline is ignored. Driven every 60 s by the orchestrator. */
  async heartbeat(): Promise<void> {
    if (this.current.status !== 'running') return
    try {
      await this.deps.client.heartbeat(this.deps.platform)
    } catch (e) {
      if (!(e instanceof QuartNetworkError)) throw e
    }
  }

  /** Applies the sync engine's reconciliation events. */
  onSyncEvent(e: SyncEvent): Promise<void> {
    return this.serial(async () => {
      if (e.type === 'entry_reconciled') {
        const cur = this.current
        if (e.entry.endedAt === null) return
        if (cur.status === 'running' && e.entry.id === cur.entryId) await this.set(STOPPED)
        else if (cur.status === 'stopped' && cur.pendingStop?.entryId === e.entry.id) {
          await this.set(cur.otherDevice ? { status: 'stopped', otherDevice: true } : STOPPED)
        }
        return
      }
      if (e.type !== 'running_adopted') return
      const cur = this.current
      const entry = e.entry
      if (cur.status === 'running' && e.staleEntryId === cur.entryId) {
        if (entry && entry.source === 'desktop' && entry.endedAt === null) {
          await this.set({
            status: 'running',
            entryId: entry.id,
            projectId: entry.projectId,
            taskId: entry.taskId,
            startedAt: entry.startedAt,
          })
        } else {
          await this.set({ status: 'stopped', otherDevice: true })
        }
        return
      }
      // The user stopped, but the stop of a split/trimmed entry was dropped: the server's tail
      // of it runs on. Close it, at the instant the user stopped.
      const stoppedByUser = this.stops.has(e.staleEntryId) || (cur.status === 'stopped' && !cur.otherDevice)
      const isOurs = cur.status !== 'running' || cur.entryId !== entry?.id
      if (entry && entry.source === 'desktop' && entry.endedAt === null && stoppedByUser && isOurs) {
        const asked = this.stops.get(e.staleEntryId) ??
          (cur.status === 'stopped' && cur.pendingStop?.entryId === e.staleEntryId ? cur.pendingStop.at : undefined) ??
          this.deps.clock.now().toISOString()
        const floor = new Date(Date.parse(entry.startedAt) + 1000).toISOString()
        const endedAt = asked > floor ? asked : floor
        await this.deps.outbox.enqueue({
          kind: 'entry',
          entryId: entry.id,
          body: { projectId: entry.projectId, taskId: entry.taskId, startedAt: entry.startedAt, endedAt, source: 'desktop' },
        })
        // The re-issued stop is for the adopted id: its confirmation clears the pending stop.
        if (cur.status === 'stopped') await this.set({ status: 'stopped', pendingStop: { entryId: entry.id, at: endedAt } })
      }
    })
  }

  private async begin(projectId: string, taskId: string | null): Promise<TimerState> {
    const { outbox, clock, newId } = this.deps
    const cur = this.current
    const at = clock.now().toISOString()
    const next: Running = { status: 'running', entryId: newId(), projectId, taskId, startedAt: at }
    const ops = [{ kind: 'entry' as const, entryId: next.entryId, body: body(next, null) }]
    if (cur.status === 'running') ops.unshift(stopOp(cur, at))
    // One atomic write: a crash can't leave the close without the open.
    await outbox.edit((all) => [...all, ...ops])
    if (cur.status === 'running') this.remember(cur.entryId, at)
    return this.set(next)
  }

  private remember(entryId: string, endedAt: string): void {
    this.stops.set(entryId, endedAt)
    if (this.stops.size > MAX_REMEMBERED_STOPS) this.stops.delete(this.stops.keys().next().value as string)
  }

  /** An entry change for this id is still waiting in the outbox. */
  private queued(entryId: string): boolean {
    return this.deps.outbox.list().some((o) => o.kind === 'entry' && o.entryId === entryId)
  }

  /** Persist, then notify. */
  private async set(s: TimerState): Promise<TimerState> {
    this.current = s
    await this.deps.store.save(s)
    for (const fn of [...this.listeners]) fn(s)
    return s
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }
}

function body(r: Running, endedAt: string | null): EntryUpsert {
  return { projectId: r.projectId, taskId: r.taskId, startedAt: r.startedAt, endedAt, source: 'desktop' }
}

function stopOp(r: Running, endedAt: string) {
  return { kind: 'entry' as const, entryId: r.entryId, body: body(r, endedAt) }
}

/** A JSON file holding the timer state, written atomically (tmp file, then rename). */
export function createFileTimerStore(path: string, fs: Pick<typeof nodeFs, 'mkdir' | 'readFile' | 'rename' | 'rm' | 'writeFile'> = nodeFs): TimerStore {
  return {
    async load() {
      try {
        const v = JSON.parse(await fs.readFile(path, 'utf8')) as unknown
        return isState(v) ? v : STOPPED
      } catch {
        return STOPPED
      }
    },
    async save(s) {
      const tmp = `${path}.${randomUUID()}.tmp`
      await fs.mkdir(dirname(path), { recursive: true })
      try {
        await fs.writeFile(tmp, JSON.stringify(s), { encoding: 'utf8', flush: true })
        await fs.rename(tmp, path)
      } catch (e) {
        await fs.rm(tmp, { force: true }).catch(() => undefined)
        throw e
      }
    },
  }
}

function isState(v: unknown): v is TimerState {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  if (o.status === 'stopped') {
    const p = o.pendingStop as Record<string, unknown> | undefined
    return (
      (o.otherDevice === undefined || typeof o.otherDevice === 'boolean') &&
      (p === undefined || (typeof p === 'object' && p !== null && typeof p.entryId === 'string' && typeof p.at === 'string'))
    )
  }
  return (
    o.status === 'running' &&
    typeof o.entryId === 'string' &&
    typeof o.projectId === 'string' &&
    (o.taskId === null || typeof o.taskId === 'string') &&
    typeof o.startedAt === 'string'
  )
}
