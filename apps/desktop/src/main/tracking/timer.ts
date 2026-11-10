import { randomUUID } from 'node:crypto'
import * as nodeFs from 'node:fs/promises'
import { dirname } from 'node:path'
import type { EntryDto, EntryUpsert, Platform } from '@quart/shared'
import { QuartApiError, QuartNetworkError } from '../api/errors'
import type { QuartClient } from '../api/client'
import { renameWithRetry, type NewOutboxOp, type Outbox, type OutboxFs } from '../sync/outbox'
import { isSplitTail, type SyncEvent } from '../sync/sync-engine'
import type { Clock } from '../util/clock'

/**
 * The user's stop of an entry: which entry, at which instant, and its project and task (used
 * to recognise the server's tail of that entry, see `isOwnTail`).
 */
export interface StopRef {
  entryId: string
  at: string
  projectId: string
  taskId: string | null
  /** This stop was re-issued by the timer (not pressed by the user): the loop guard remembers it. */
  reissued?: boolean
}

/**
 * What this device is tracking right now.
 *
 * `otherDevice` is set on `stopped` when the server shows the person tracking somewhere else
 * (another device or source), so the UI can say "another device is tracking":
 * - `stopped_here`: this device's timer was running and stopped because of it;
 * - `elsewhere`: nothing was running here (a first sign-in, or the person had stopped this one).
 * It is cleared by the next state change or when reconcile sees nothing running on the server.
 *
 * `pendingStop` is the user's stop of an entry, kept (also across restarts) until something
 * new starts, or the server is seen running nothing with the stop sent. If the stop is dropped
 * and the server's tail of the entry runs on (`running_adopted`, or reconcile), the re-issued
 * stop uses this instant, so paid time is never extended. A successful stop sends no event, so
 * the value may stay for a while after it; it only ever matches this device's own tail.
 *
 * `stopRejected` is set when the server keeps refusing the same re-issued stop (same entry,
 * same instant, e.g. 422 validation) and the timer stopped retrying; the UI should tell the
 * person that the stop could not be saved. It clears with the next state change.
 */
export type OtherDevice = 'stopped_here' | 'elsewhere'

export type TimerState =
  | { status: 'stopped'; otherDevice?: OtherDevice; pendingStop?: StopRef; stopRejected?: boolean }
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
  /**
   * When the person was last seen working on the running entry, if earlier than now: the start
   * of an idle prompt nobody answered (after a sleep, a crash, or walking away). Null when this
   * device tracked until now.
   */
  lastAlive?: (s: Extract<TimerState, { status: 'running' }>) => Date | null
}

type Running = Extract<TimerState, { status: 'running' }>

const STOPPED: TimerState = { status: 'stopped' }
const MAX_REMEMBERED = 20
const SLOT_MS = 600_000
const SECOND_MS = 1000

const lc = (id: string) => id.toLowerCase()

/**
 * The running server entry `x` is this device's own continuation of `ref`, not another
 * machine's timer: the same id (a trim: a screenshot deletion moved its start), or the split
 * tail of `ref` as the server stores it now (`stale`; `isSplitTail`: slots were cut out of it,
 * so it ends a whole number of 10-minute slots before `x` starts, with the same project, task
 * and source). Without `stale` only a trim can match.
 *
 * For a stop (`ref.at`): when `stale` ends at that very instant, the server took this device's
 * stop and the entry was closed then, not cut while it ran, so nothing running now is its tail
 * (even a stop that fell exactly on a boundary).
 */
export function isOwnTail(
  x: EntryDto,
  ref: { entryId: string; at?: string },
  stale: EntryDto | null | undefined,
): boolean {
  if (x.source !== 'desktop' || x.endedAt !== null) return false
  if (lc(x.id) === lc(ref.entryId)) return true
  if (stale === null || stale === undefined || lc(stale.id) !== lc(ref.entryId)) return false
  if (ref.at !== undefined && stale.endedAt !== null && Date.parse(stale.endedAt) === Date.parse(ref.at)) return false
  return isSplitTail(x, stale)
}

/** Could be `ref`'s split tail, so `ref` as stored is worth fetching: a desktop timer on the grid with its project and task. */
function mayBeTail(x: EntryDto, ref: { entryId: string; projectId: string; taskId: string | null }): boolean {
  return (
    x.source === 'desktop' &&
    x.endedAt === null &&
    lc(x.id) !== lc(ref.entryId) &&
    Date.parse(x.startedAt) % SLOT_MS === 0 &&
    lc(x.projectId) === lc(ref.projectId) &&
    lc(x.taskId ?? '') === lc(ref.taskId ?? '')
  )
}

/**
 * Owns "what is this device tracking". Every change goes to the durable outbox first (one
 * atomic write for a switch), then the state is persisted, then listeners are told. The sync
 * engine sends the outbox; the orchestrator wakes it and calls `reconcile()` at launch and when
 * the network returns, `heartbeat()` every 60 s, and feeds sync events to `onSyncEvent`.
 *
 * Calls are serialised, but never while waiting for the network: instants (`now`, a stop's
 * `at`) are taken when the call is made, and `reconcile` fetches outside the lock and applies
 * its answer only if nothing changed meanwhile. Call `load()` once before use.
 */
export class TimerService {
  private current: TimerState = STOPPED
  private readonly listeners = new Set<(s: TimerState) => void>()
  private chain: Promise<unknown> = Promise.resolve()
  /** Entries the user stopped in this session (lower-case id), for a re-issued stop. */
  private readonly stops = new Map<string, StopRef>()
  /** Running entries the server answered closed (lower-case id): a `running_adopted` follows. */
  private readonly closedRemotely = new Map<string, Running>()
  private detached = false

  constructor(private readonly deps: TimerDeps) {}

  /**
   * The session this service belongs to is over (another person signed in): from now on it
   * changes nothing, neither its state nor the state file (now the next person's) nor its
   * listeners, whatever answer still arrives.
   */
  detach(): void {
    this.detached = true
    this.listeners.clear()
  }

  /**
   * Reads the persisted state and reconciles it with the queued entry ops (a crash can fall
   * between the outbox write and the state save): the last queued entry op decides, so a start
   * in the queue means running and a stop means stopped. Rejects if the state can't be read.
   */
  async load(): Promise<TimerState> {
    const saved = await this.deps.store.load()
    const implied = this.fromQueue(saved)
    this.current = implied ?? saved
    if (implied) await this.deps.store.save(implied).catch(() => undefined)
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
    const pressed = this.deps.clock.now()
    return this.serial(() => this.begin(projectId, taskId, pressed))
  }

  /** Stops at `at` (default: the moment of the call). Already stopped: nothing is enqueued. The server clamps at 24 h. */
  stop(at?: Date): Promise<TimerState> {
    const pressed = at ?? this.deps.clock.now()
    return this.serial(async () => {
      const cur = this.current
      if (cur.status !== 'running') return cur
      const ref: StopRef = {
        entryId: cur.entryId,
        at: pressed.toISOString(),
        projectId: cur.projectId,
        taskId: cur.taskId,
      }
      await this.deps.outbox.enqueue(stopOp(cur, ref.at))
      this.remember(ref)
      return this.set({ status: 'stopped', pendingStop: ref })
    })
  }

  /** Closes the running entry and opens a new one (new id) at the same instant. */
  switchTo(projectId: string, taskId: string | null): Promise<TimerState> {
    const pressed = this.deps.clock.now()
    return this.serial(() => this.begin(projectId, taskId, pressed))
  }

  /**
   * Compares local state with the server. Any network or unexpected API error keeps the local
   * state. A server entry running elsewhere stops the local timer with `otherDevice`; this
   * device's own tail of an entry (a trim or split, `isOwnTail`) is adopted, or stopped again
   * if the user had stopped; a local entry closed elsewhere stops it plainly. Entries with
   * changes still queued are left to the sync engine, which reconciles them (`onSyncEvent`).
   * The requests run outside the lock; the answer is dropped if the state changed meanwhile.
   */
  async reconcile(): Promise<TimerState> {
    const snap = this.current
    const queued = this.queuedIds()
    let server: EntryDto | null
    try {
      server = (await this.deps.client.running()).entry
    } catch {
      return this.current
    }
    let closed = false
    // The entry the local state refers to, as stored, when the answer depends on it: a running
    // entry the server runs no more, one whose split tail the server may run now, or one the
    // server closed while the person was away (its stored end bounds the stop at `lastAlive`).
    const ref = snap.status === 'running' ? snap : snap.pendingStop
    let stale: EntryDto | null = null
    let staleUnknown = false
    const away = snap.status === 'running' && this.deps.lastAlive?.(snap) != null
    if (snap.status === 'running' && server === null && !queued.has(lc(snap.entryId))) {
      try {
        stale = await this.deps.client.getEntry(snap.entryId)
        closed = stale.endedAt !== null
      } catch (e) {
        // Network error, 404 (not sent yet), 409 overlap (the sync engine resolves it): keep.
        closed = e instanceof QuartApiError && e.status === 409 && e.code === 'entry_closed'
      }
    } else if (
      ref &&
      server &&
      lc(server.id) !== lc(ref.entryId) &&
      !queued.has(lc(ref.entryId)) &&
      !queued.has(lc(server.id)) &&
      (mayBeTail(server, ref) || away)
    ) {
      try {
        stale = await this.deps.client.getEntry(ref.entryId)
      } catch (e) {
        // Not stored (404): no tail of it. Anything else: decide at the next reconcile.
        staleUnknown = !(e instanceof QuartApiError && e.status === 404)
      }
    }
    return this.serial(async () => {
      const cur = this.current
      if (cur !== snap) return cur
      if (cur.status === 'running') {
        if (server === null) {
          if (!closed) return cur
          const stop = await this.stopAtLastSign(cur, stale)
          return this.set(stop ? { status: 'stopped', pendingStop: stop } : STOPPED)
        }
        if (lc(server.id) === lc(cur.entryId) || queued.has(lc(cur.entryId))) return cur
        if (isOwnTail(server, cur, stale)) return this.set(running(server))
        if (staleUnknown) return cur
        const stop = await this.stopAtLastSign(cur, stale)
        return this.set({ status: 'stopped', otherDevice: 'stopped_here', ...(stop ? { pendingStop: stop } : {}) })
      }
      const pending = cur.pendingStop
      const pendingQueued = pending !== undefined && queued.has(lc(pending.entryId))
      if (server === null) {
        // Nothing runs on the server: otherDevice is over, and so is a stop that was sent.
        const keep = pendingQueued ? pending : undefined
        if (!cur.otherDevice && keep === pending) return cur
        return this.set(keep ? { status: 'stopped', pendingStop: keep } : STOPPED)
      }
      if (pendingQueued || queued.has(lc(server.id))) return cur
      if (pending && isOwnTail(server, pending, stale)) {
        const r = await this.reissue(server, pending)
        return r.blocked && cur.stopRejected ? cur : this.set(this.stoppedAfter(r))
      }
      if (cur.otherDevice || staleUnknown) return cur
      return this.set({ status: 'stopped', otherDevice: 'elsewhere', ...(pending ? { pendingStop: pending } : {}) })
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

  /**
   * Applies the sync engine's reconciliation events. A refused entry change arrives as
   * `entry_reconciled` then `running_adopted`; neither one alone is final.
   */
  onSyncEvent(e: SyncEvent): Promise<void> {
    return this.serial(async () => {
      const cur = this.current
      if (e.type === 'entry_reconciled') {
        if (e.entry.endedAt === null || cur.status !== 'running' || lc(e.entry.id) !== lc(cur.entryId)) return
        // Closed elsewhere. The adopt step that follows needs to know it was the running entry.
        this.closedRemotely.set(lc(cur.entryId), cur)
        cap(this.closedRemotely)
        await this.set(STOPPED)
        return
      }
      if (e.type !== 'running_adopted') return
      const stale = lc(e.staleEntryId)
      const entry = e.entry

      const runRef = cur.status === 'running' && lc(cur.entryId) === stale ? cur : this.closedRemotely.get(stale)
      if (runRef) {
        this.closedRemotely.delete(stale)
        if (entry && isOwnTail(entry, runRef, e.staleEntry)) {
          await this.set(running(entry))
          return
        }
        const stop = await this.stopAtLastSign(runRef, e.staleEntry)
        await this.set({ status: 'stopped', otherDevice: 'stopped_here', ...(stop ? { pendingStop: stop } : {}) })
        return
      }

      // The user stopped, but the stop of a trimmed/split entry was dropped: the server's tail
      // of it runs on. Close it, at the instant the user stopped.
      const pend = cur.status === 'stopped' ? cur.pendingStop : undefined
      const ref = this.stops.get(stale) ?? (pend && lc(pend.entryId) === stale ? pend : undefined)
      if (!ref) return
      const ownRunning = cur.status === 'running' && entry !== null && lc(cur.entryId) === lc(entry.id)
      if (entry && !ownRunning && isOwnTail(entry, ref, e.staleEntry)) {
        const r = await this.reissue(entry, ref)
        if (cur.status === 'stopped' && !(r.blocked && cur.stopRejected)) await this.set(this.stoppedAfter(r))
      } else if (cur.status === 'stopped') {
        // The person had stopped this timer; another device runs one now.
        await this.set(entry === null ? STOPPED : { status: 'stopped', otherDevice: 'elsewhere' })
      }
    })
  }

  private async begin(projectId: string, taskId: string | null, pressed: Date): Promise<TimerState> {
    const { outbox, newId } = this.deps
    const cur = this.current
    // The old entry must keep a positive length: the switch can't be before its start + 1 s.
    let atMs = pressed.getTime()
    if (cur.status === 'running') atMs = Math.max(atMs, Date.parse(cur.startedAt) + SECOND_MS)
    const at = new Date(atMs).toISOString()
    const next: Running = { status: 'running', entryId: newId(), projectId, taskId, startedAt: at }
    const ops: NewOutboxOp[] = [{ kind: 'entry', entryId: next.entryId, body: body(next, null) }]
    if (cur.status === 'running') ops.unshift(stopOp(cur, at))
    // One atomic write: a crash can't leave the close without the open.
    await outbox.edit((all) => [...all, ...ops])
    if (cur.status === 'running') {
      this.remember({ entryId: cur.entryId, at, projectId: cur.projectId, taskId: cur.taskId })
    }
    return this.set(next)
  }

  /**
   * This device's running entry was closed on the server (the person started a timer on another
   * device, or the company's status changed) while nobody was here. If the person was last seen
   * earlier than where the server closed it, the device's stop at that instant shortens it: the
   * server takes one earlier stop of an entry it closed (api.ts, EntryUpsert). Never later than
   * the stored end (the server would refuse it), never before the start + 1 s.
   */
  private async stopAtLastSign(run: Running, stored: EntryDto | null | undefined): Promise<StopRef | null> {
    const seen = this.deps.lastAlive?.(run)
    if (!seen || !stored?.endedAt || lc(stored.id) !== lc(run.entryId)) return null
    const at = Math.max(seen.getTime(), Date.parse(run.startedAt) + SECOND_MS)
    if (!Number.isFinite(at) || at >= Date.parse(stored.endedAt)) return null
    const ref: StopRef = { entryId: run.entryId, at: new Date(at).toISOString(), projectId: run.projectId, taskId: run.taskId }
    await this.deps.outbox.enqueue(stopOp(run, ref.at))
    this.remember(ref)
    return ref
  }

  /** Enqueues the stop of the server's tail of `ref`, at the user's instant (at least 1 s after the tail's start). */
  private async reissue(tail: EntryDto, ref: StopRef): Promise<{ ref: StopRef; blocked: boolean }> {
    const floor = Date.parse(tail.startedAt) + SECOND_MS
    const at = new Date(Math.max(Date.parse(ref.at), floor)).toISOString()
    // Loop guard: the same stop (id and instant) was just re-issued and came back. Don't send it again.
    if (ref.reissued && lc(ref.entryId) === lc(tail.id) && ref.at === at) return { ref, blocked: true }
    await this.deps.outbox.enqueue({
      kind: 'entry',
      entryId: tail.id,
      body: { projectId: tail.projectId, taskId: tail.taskId, startedAt: tail.startedAt, endedAt: at, source: 'desktop' },
    })
    const moved: StopRef = { entryId: tail.id, at, projectId: tail.projectId, taskId: tail.taskId, reissued: true }
    this.remember(moved)
    return { ref: moved, blocked: false }
  }

  /** The stopped state after a re-issue; `stopRejected` when the loop guard fired. */
  private stoppedAfter(r: { ref: StopRef; blocked: boolean }): TimerState {
    return r.blocked
      ? { status: 'stopped', pendingStop: r.ref, stopRejected: true }
      : { status: 'stopped', pendingStop: r.ref }
  }

  private remember(ref: StopRef): void {
    this.stops.set(lc(ref.entryId), ref)
    cap(this.stops)
  }

  /** Lower-case ids of entries with a change still waiting in the outbox. */
  private queuedIds(): Set<string> {
    const ids = new Set<string>()
    for (const o of this.deps.outbox.list()) if (o.kind === 'entry') ids.add(lc(o.entryId))
    return ids
  }

  /**
   * The state the queued entry ops imply, when it differs from the persisted one. The last op
   * per entry id counts: a queued start with no later op for its id is running (it may sit
   * before a re-issued stop of a tail); otherwise the saved running id's own last op decides.
   */
  private fromQueue(saved: TimerState): TimerState | null {
    const ops = this.deps.outbox.list().filter((o) => o.kind === 'entry')
    if (ops.length === 0) return null
    const lastById = new Map<string, (typeof ops)[number]>()
    for (const o of ops) if (o.kind === 'entry') lastById.set(lc(o.entryId), o)
    let open: (typeof ops)[number] | undefined
    for (const o of ops) {
      if (o.kind === 'entry' && lastById.get(lc(o.entryId)) === o && o.body.endedAt === null) open = o
    }
    if (open && open.kind === 'entry') {
      if (saved.status === 'running' && lc(saved.entryId) === lc(open.entryId)) return null
      const b = open.body
      return { status: 'running', entryId: open.entryId, projectId: b.projectId, taskId: b.taskId, startedAt: b.startedAt }
    }
    const closedState = (o: (typeof ops)[number]): TimerState | null => {
      if (o.kind !== 'entry' || o.body.endedAt === null) return null
      const { projectId, taskId, endedAt } = o.body
      return { status: 'stopped', pendingStop: { entryId: o.entryId, at: endedAt, projectId, taskId } }
    }
    if (saved.status === 'running') {
      const own = lastById.get(lc(saved.entryId))
      return own ? closedState(own) : null
    }
    if (saved.pendingStop && lastById.has(lc(saved.pendingStop.entryId))) return null
    return closedState(ops[ops.length - 1]!)
  }

  /**
   * Assign, persist, notify. If the save fails the in-memory state still follows the outbox (the
   * op is already committed), listeners hear it, and the error is rethrown; `load()` repairs the
   * file from the outbox after a restart. A throwing listener is logged and skipped.
   */
  private async set(s: TimerState): Promise<TimerState> {
    if (this.detached) return s
    this.current = s
    try {
      await this.deps.store.save(s)
    } finally {
      for (const fn of [...this.listeners]) {
        try {
          fn(s)
        } catch (err) {
          console.error('Timer listener failed', err)
        }
      }
    }
    return s
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => undefined)
    return run
  }
}

function cap(m: Map<string, unknown>): void {
  if (m.size > MAX_REMEMBERED) m.delete(m.keys().next().value as string)
}

function running(e: EntryDto): Running {
  return { status: 'running', entryId: e.id, projectId: e.projectId, taskId: e.taskId, startedAt: e.startedAt }
}

function body(r: Running, endedAt: string | null): EntryUpsert {
  return { projectId: r.projectId, taskId: r.taskId, startedAt: r.startedAt, endedAt, source: 'desktop' }
}

function stopOp(r: Running, endedAt: string): NewOutboxOp {
  return { kind: 'entry', entryId: r.entryId, body: body(r, endedAt) }
}

/**
 * A JSON file holding the timer state, written atomically (tmp file, then rename with the
 * outbox's retry for Windows file locks). A missing or malformed file is `stopped`; any other
 * read error rejects, so a locked file is never mistaken for "stopped".
 */
export function createFileTimerStore(path: string, fs: OutboxFs = nodeFs): TimerStore {
  return {
    async load() {
      let text: string
      try {
        text = await fs.readFile(path, 'utf8')
      } catch (e) {
        if (e && typeof e === 'object' && (e as { code?: unknown }).code === 'ENOENT') return STOPPED
        throw e
      }
      try {
        const v = JSON.parse(text) as unknown
        if (!isState(v)) return STOPPED
        // Saved by an older app, where `true` always meant this timer was stopped by another device.
        if (v.status === 'stopped' && (v.otherDevice as unknown) === true) return { ...v, otherDevice: 'stopped_here' }
        return v
      } catch {
        return STOPPED
      }
    },
    async save(s) {
      const tmp = `${path}.${randomUUID()}.tmp`
      await fs.mkdir(dirname(path), { recursive: true })
      try {
        await fs.writeFile(tmp, JSON.stringify(s), { encoding: 'utf8', flush: true })
        await renameWithRetry(fs, tmp, path)
      } catch (e) {
        await fs.rm(tmp, { force: true }).catch(() => undefined)
        throw e
      }
    },
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string'

function isState(v: unknown): v is TimerState {
  if (typeof v !== 'object' || v === null) return false
  const o = v as Record<string, unknown>
  if (o.status === 'stopped') {
    const p = o.pendingStop as Record<string, unknown> | undefined
    return (
      (o.otherDevice === undefined || o.otherDevice === true || o.otherDevice === 'stopped_here' || o.otherDevice === 'elsewhere') &&
      (o.stopRejected === undefined || typeof o.stopRejected === 'boolean') &&
      (p === undefined ||
        (typeof p === 'object' &&
          p !== null &&
          isStr(p.entryId) &&
          isStr(p.at) &&
          isStr(p.projectId) &&
          (p.taskId === null || isStr(p.taskId)) &&
          (p.reissued === undefined || typeof p.reissued === 'boolean')))
    )
  }
  return (
    o.status === 'running' &&
    isStr(o.entryId) &&
    isStr(o.projectId) &&
    (o.taskId === null || isStr(o.taskId)) &&
    isStr(o.startedAt)
  )
}
