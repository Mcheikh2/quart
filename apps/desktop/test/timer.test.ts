import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EntryDto, RunningEntryResponse } from '@quart/shared'
import { QuartApiError, QuartNetworkError } from '../src/main/api/errors'
import { Outbox } from '../src/main/sync/outbox'
import type { SyncEvent } from '../src/main/sync/sync-engine'
import { createFileTimerStore, TimerService, type TimerState } from '../src/main/tracking/timer'

const E1 = '11111111-1111-4111-8111-111111111111'
const E2 = '22222222-2222-4222-8222-222222222222'
const E3 = '33333333-3333-4333-8333-333333333333'
const P1 = '44444444-4444-4444-8444-444444444444'
const P2 = '55555555-5555-4555-8555-555555555555'
const T0 = '2026-11-08T09:00:00.000Z'
const DAY = '2026-11-08'

const dto = (id: string, over: Partial<EntryDto> = {}): EntryDto => ({
  id,
  projectId: P1,
  taskId: null,
  startedAt: T0,
  endedAt: null,
  source: 'desktop',
  workDay: DAY,
  ...over,
})

let dir: string
let now: Date
let ids: string[]
let saved: TimerState[]
const client = {
  running: vi.fn<() => Promise<RunningEntryResponse>>(),
  getEntry: vi.fn<(id: string) => Promise<EntryDto>>(),
  heartbeat: vi.fn<(p: string) => Promise<void>>(),
}
let outbox: Outbox

/** When the tracker last saw the person on the running entry (an unanswered idle prompt), if earlier than now. */
let lastSeen: string | null
/** A loaded service starting from `state`. */
const make = async (state: TimerState = { status: 'stopped' }) => {
  const t = new TimerService({
    outbox,
    client: client as never,
    clock: { now: () => now },
    store: { load: async () => state, save: async (s) => void saved.push(s) },
    newId: () => ids.shift() ?? 'x',
    platform: 'windows',
    lastAlive: () => (lastSeen ? new Date(lastSeen) : null),
  })
  await t.load()
  return t
}
const entryOps = () => outbox.list().filter((o) => o.kind === 'entry')
const bodies = () => entryOps().map((o) => (o.kind === 'entry' ? { id: o.entryId, ...o.body } : null))
const RUNNING: TimerState = { status: 'running', entryId: E1, projectId: P1, taskId: null, startedAt: T0 }
const PEND = (entryId: string, at: string) => ({ entryId, at, projectId: P1, taskId: null })

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quart-timer-'))
  outbox = await Outbox.open(join(dir, 'outbox.json'))
  now = new Date(T0)
  ids = [E1, E2, E3]
  saved = []
  lastSeen = null
  vi.resetAllMocks()
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('TimerService', () => {
  it('start enqueues a running upsert and persists state', async () => {
    const t = await make()
    const seen: TimerState[] = []
    t.onChange((s) => seen.push(s))
    const s = await t.start(P1, null)
    expect(s).toEqual({ status: 'running', entryId: E1, projectId: P1, taskId: null, startedAt: T0 })
    expect(bodies()).toEqual([{ id: E1, projectId: P1, taskId: null, startedAt: T0, endedAt: null, source: 'desktop' }])
    expect(saved).toEqual([s])
    expect(seen).toEqual([s])
  })

  it('stop enqueues the same id with endedAt; stopping again is a no-op', async () => {
    const t = await make()
    await t.start(P1, 'task')
    now = new Date('2026-11-08T10:00:00.000Z')
    expect(await t.stop()).toEqual({
      status: 'stopped',
      pendingStop: { entryId: E1, at: '2026-11-08T10:00:00.000Z', projectId: P1, taskId: 'task' },
    })
    expect(bodies()[1]).toEqual({
      id: E1, projectId: P1, taskId: 'task', startedAt: T0, endedAt: '2026-11-08T10:00:00.000Z', source: 'desktop',
    })
    await t.stop()
    expect(entryOps()).toHaveLength(2)
  })

  it('stop(at) uses the given instant', async () => {
    const t = await make()
    await t.start(P1, null)
    await t.stop(new Date('2026-11-08T09:30:00.000Z'))
    expect(bodies()[1]?.endedAt).toBe('2026-11-08T09:30:00.000Z')
  })

  it('switchTo closes and opens with a new id at the same instant', async () => {
    const t = await make()
    await t.start(P1, null)
    now = new Date('2026-11-08T09:20:00.000Z')
    const s = await t.switchTo(P2, null)
    expect(s).toMatchObject({ status: 'running', entryId: E2, projectId: P2, startedAt: now.toISOString() })
    expect(bodies()[1]).toMatchObject({ id: E1, endedAt: now.toISOString() })
    expect(bodies()[2]).toMatchObject({ id: E2, startedAt: now.toISOString(), endedAt: null })
  })

  it('start while running behaves as switchTo', async () => {
    const t = await make()
    await t.start(P1, null)
    await t.start(P2, null)
    expect(bodies().map((b) => [b?.id, b?.endedAt === null])).toEqual([[E1, true], [E1, false], [E2, true]])
  })

  it('state persists across restart', async () => {
    const t = await make()
    await t.start(P1, null)
    const t2 = await make(saved[saved.length - 1])
    expect(t2.state()).toEqual(t.state())
  })

  it('reconcile adopts or closes the server running entry', async () => {
    // stopped locally, another device is tracking
    const t = await make()
    client.running.mockResolvedValue({ entry: dto(E2, { source: 'extension' }) })
    expect(await t.reconcile()).toEqual({ status: 'stopped', otherDevice: 'elsewhere' })
    // same id: keep
    const r = await make(RUNNING)
    client.running.mockResolvedValue({ entry: dto(E1) })
    expect((await r.reconcile()).status).toBe('running')
    // server not running, entry closed elsewhere
    client.running.mockResolvedValue({ entry: null })
    client.getEntry.mockResolvedValue(dto(E1, { endedAt: '2026-11-08T09:40:00.000Z' }))
    expect(await r.reconcile()).toEqual({ status: 'stopped' })
  })

  it('reconcile clears otherDevice once the server runs nothing', async () => {
    const t = await make({ status: 'stopped', otherDevice: 'elsewhere' })
    client.running.mockResolvedValue({ entry: null })
    expect(await t.reconcile()).toEqual({ status: 'stopped' })
  })

  it('reconcile keeps a running entry the server still runs or has not seen yet', async () => {
    const r = await make(RUNNING)
    client.running.mockResolvedValue({ entry: null })
    client.getEntry.mockResolvedValue(dto(E1))
    expect((await r.reconcile()).status).toBe('running')
    client.getEntry.mockRejectedValue(new QuartApiError(404, 'not_found'))
    expect((await r.reconcile()).status).toBe('running')
  })

  it('reconcile treats 409 entry_closed from the fetch as closed, overlap as keep', async () => {
    const r = await make(RUNNING)
    client.running.mockResolvedValue({ entry: null })
    client.getEntry.mockRejectedValue(new QuartApiError(409, 'overlap'))
    expect((await r.reconcile()).status).toBe('running')
    client.getEntry.mockRejectedValue(new QuartApiError(409, 'entry_closed'))
    expect((await r.reconcile()).status).toBe('stopped')
  })

  it('reconcile offline keeps local state', async () => {
    const r = await make(RUNNING)
    client.running.mockRejectedValue(new QuartNetworkError('offline'))
    expect((await r.reconcile()).status).toBe('running')
    client.running.mockResolvedValue({ entry: null })
    client.getEntry.mockRejectedValue(new QuartNetworkError('offline'))
    expect((await r.reconcile()).status).toBe('running')
  })

  it('detach(): the previous session’s service changes nothing any more', async () => {
    const t = await make(RUNNING)
    const seen: TimerState[] = []
    t.onChange((s) => seen.push(s))
    let answer!: (r: RunningEntryResponse) => void
    client.running.mockReturnValue(new Promise((res) => (answer = res)))
    const late = t.reconcile() // in flight when another person signs in
    t.detach()
    answer({ entry: dto(E2, { source: 'extension' }) })
    await late
    expect(saved).toEqual([]) // timer.json is the next person's now
    expect(seen).toEqual([])
    expect(t.state()).toEqual(RUNNING)
  })

  it('heartbeat posts only while running and ignores network errors', async () => {
    const t = await make()
    await t.heartbeat()
    expect(client.heartbeat).not.toHaveBeenCalled()
    await t.start(P1, null)
    await t.heartbeat()
    expect(client.heartbeat).toHaveBeenCalledWith('windows')
    client.heartbeat.mockRejectedValue(new QuartNetworkError('offline'))
    await expect(t.heartbeat()).resolves.toBeUndefined()
  })
})

describe('TimerService.onSyncEvent', () => {
  /** The engine's event: the server's running entry, and the stale one (E1) as the server stores it. */
  const adopted = (entry: EntryDto | null, staleEntry: EntryDto | null = null): SyncEvent => ({
    type: 'running_adopted',
    staleEntryId: E1,
    entry,
    staleEntry,
  })
  /** E1 as a screenshot deletion of the slot [end, end + 10 min) leaves it. */
  const cutAt = (end: string) => dto(E1, { endedAt: end })

  it('adopts the split tail (boundary start, same project and task) replacing the stale running id', async () => {
    const t = await make(RUNNING)
    await t.onSyncEvent(adopted(dto(E2, { startedAt: '2026-11-08T09:20:00.000Z' }), cutAt('2026-11-08T09:10:00.000Z')))
    expect(t.state()).toEqual({
      status: 'running', entryId: E2, projectId: P1, taskId: null, startedAt: '2026-11-08T09:20:00.000Z',
    })
    expect(saved.at(-1)).toEqual(t.state())
  })

  it('adopts the tail after several cut slots (deletions one after the other, or an admin cut on the web)', async () => {
    for (const start of ['2026-11-08T09:30:00.000Z', '2026-11-08T09:40:00.000Z']) {
      const t = await make(RUNNING)
      await t.onSyncEvent(adopted(dto(E2, { startedAt: start }), cutAt('2026-11-08T09:10:00.000Z')))
      expect(t.state()).toMatchObject({ status: 'running', entryId: E2, startedAt: start })
    }
  })

  it('adopts a trim (same id, new startedAt), comparing ids case-insensitively', async () => {
    const t = await make(RUNNING)
    await t.onSyncEvent({
      type: 'running_adopted',
      staleEntryId: E1.toUpperCase(),
      entry: dto(E1, { startedAt: '2026-11-08T09:07:00.000Z' }),
      staleEntry: null,
    })
    expect(t.state()).toMatchObject({ status: 'running', entryId: E1, startedAt: '2026-11-08T09:07:00.000Z' })
  })

  it("never adopts another machine's entry", async () => {
    const cut = cutAt('2026-11-08T09:10:00.000Z')
    for (const [other, stale] of [
      [dto(E2, { startedAt: '2026-11-08T09:17:00.000Z' }), cut], // not on the grid
      [dto(E2, { startedAt: '2026-11-08T09:20:00.000Z', projectId: P2 }), cut], // other project
      [dto(E2, { startedAt: '2026-11-08T09:20:00.000Z', taskId: 'x' }), cut], // other task
      // Started on the grid elsewhere, which closed E1 right there (no deleted slot in between).
      [dto(E2, { startedAt: '2026-11-08T09:20:00.000Z' }), cutAt('2026-11-08T09:20:00.000Z')],
      [dto(E2, { startedAt: '2026-11-08T09:20:00.000Z' }), null], // E1 as stored unknown
    ] as const) {
      const t = await make(RUNNING)
      await t.onSyncEvent(adopted(other, stale))
      expect(t.state()).toEqual({ status: 'stopped', otherDevice: 'stopped_here' })
    }
  })

  it('flags otherDevice when the adopted entry is not desktop or null', async () => {
    const t = await make(RUNNING)
    await t.onSyncEvent(adopted(dto(E2, { source: 'extension' })))
    expect(t.state()).toEqual({ status: 'stopped', otherDevice: 'stopped_here' })
    expect(saved.at(-1)).toEqual(t.state())
    const u = await make(RUNNING)
    await u.onSyncEvent(adopted(null))
    expect(u.state()).toEqual({ status: 'stopped', otherDevice: 'stopped_here' })
  })

  it('re-issues the stop for an adopted desktop entry when the user had stopped', async () => {
    const t = await make()
    await t.start(P1, null)
    now = new Date('2026-11-08T09:30:00.000Z')
    await t.stop()
    await t.onSyncEvent(adopted(dto(E2, { startedAt: '2026-11-08T09:20:00.000Z' }), cutAt('2026-11-08T09:10:00.000Z')))
    expect(bodies().at(-1)).toMatchObject({
      id: E2, startedAt: '2026-11-08T09:20:00.000Z', endedAt: '2026-11-08T09:30:00.000Z',
    })
    expect(t.state()).toMatchObject({ status: 'stopped' })
  })

  it('after a restart, a re-issued stop uses the persisted stop instant', async () => {
    const t = await make()
    await t.start(P1, null)
    await t.stop(new Date('2026-11-08T09:30:00.000Z'))
    const t2 = await make(saved.at(-1)) // restart: in-memory stops are gone
    now = new Date('2026-11-08T12:00:00.000Z')
    await t2.onSyncEvent(adopted(dto(E2, { startedAt: '2026-11-08T09:20:00.000Z' }), cutAt('2026-11-08T09:10:00.000Z')))
    expect(bodies().at(-1)).toMatchObject({ id: E2, endedAt: '2026-11-08T09:30:00.000Z' })
  })

  it('floors a re-issued stop at startedAt + 1 s', async () => {
    const t = await make({ status: 'stopped', pendingStop: PEND(E1, '2026-11-08T09:05:00.000Z') })
    await t.onSyncEvent(adopted(dto(E1, { startedAt: '2026-11-08T09:10:00.000Z' })))
    expect(bodies().at(-1)).toMatchObject({ endedAt: '2026-11-08T09:10:01.000Z' })
  })

  it('keeps pendingStop until something new starts, then drops it', async () => {
    const t = await make()
    await t.start(P1, null)
    await t.stop(new Date('2026-11-08T09:30:00.000Z'))
    await t.onSyncEvent({ type: 'entry_reconciled', entry: dto(E1, { endedAt: '2026-11-08T09:30:00.000Z' }) })
    expect(t.state()).toMatchObject({ status: 'stopped', pendingStop: { entryId: E1 } })
    await t.start(P2, null)
    expect(JSON.stringify(t.state())).not.toContain('pendingStop')
  })

  it('does not re-stop without a pending stop for the stale id', async () => {
    const t = await make({ status: 'stopped' })
    await t.onSyncEvent(adopted(dto(E2)))
    expect(entryOps()).toHaveLength(0)
  })

  it("never stops another machine's entry after the user's stop", async () => {
    // A stopped and slept; machine B started E9 meanwhile.
    for (const other of [
      dto(E3, { startedAt: '2026-11-08T11:03:00.000Z' }), // off the grid
      // On the grid, a whole number of slots after E1's end, but E1 ended at this device's own stop
      // (taken by the server, even exactly on a boundary): it was closed, not cut.
      dto(E3, { startedAt: '2026-11-08T11:10:00.000Z' }),
      dto(E3, { startedAt: '2026-11-08T09:10:00.000Z', projectId: P2 }), // other project
    ]) {
      const t = await make({ status: 'stopped', pendingStop: PEND(E1, '2026-11-08T10:00:00.000Z') })
      await t.onSyncEvent(adopted(other, cutAt('2026-11-08T10:00:00.000Z')))
      expect(entryOps()).toHaveLength(0)
      // The person had stopped this timer: the other device didn't stop it.
      expect(t.state()).toEqual({ status: 'stopped', otherDevice: 'elsewhere' })
    }
  })

  describe('the real event pair (entry_reconciled, then running_adopted)', () => {
    // A deletion cut the slot [09:10, 09:20) out of E1: E1 ends at 09:10, its tail E3 runs from 09:20.
    const closed = dto(E1, { endedAt: '2026-11-08T09:10:00.000Z' })
    const tail = dto(E3, { startedAt: '2026-11-08T09:20:00.000Z' })
    const pair = async (t: TimerService, tailEntry: EntryDto | null) => {
      await t.onSyncEvent({ type: 'entry_reconciled', entry: closed })
      await t.onSyncEvent(adopted(tailEntry, closed))
    }

    it('stopped, after a restart: the tail is stopped at the persisted instant', async () => {
      const t = await make()
      await t.start(P1, null)
      await t.stop(new Date('2026-11-08T09:30:00.000Z'))
      const t2 = await make(saved.at(-1))
      now = new Date('2026-11-08T12:00:00.000Z')
      await pair(t2, tail)
      expect(bodies().at(-1)).toMatchObject({ id: E3, endedAt: '2026-11-08T09:30:00.000Z' })
      expect(t2.state()).toMatchObject({ status: 'stopped', pendingStop: { entryId: E3 } })
    })

    it('stopped, after a launch reconcile that left the queued stop alone', async () => {
      const t = await make()
      await t.start(P1, null)
      await t.stop(new Date('2026-11-08T09:30:00.000Z'))
      const t2 = await make(saved.at(-1)) // the stop op is still queued
      client.running.mockResolvedValue({ entry: dto(E1) })
      const before = entryOps().length
      expect(await t2.reconcile()).toMatchObject({ status: 'stopped', pendingStop: { entryId: E1 } })
      expect(entryOps()).toHaveLength(before)
      await outbox.ack(outbox.head()!.id) // start sent
      await outbox.ack(outbox.head()!.id) // the stop was refused: pair arrives
      now = new Date('2026-11-08T12:00:00.000Z')
      await pair(t2, tail)
      expect(bodies().at(-1)).toMatchObject({ id: E3, endedAt: '2026-11-08T09:30:00.000Z' })
      expect(t2.state()).not.toHaveProperty('otherDevice')
    })

    it('stopped: a launch reconcile stops the own tail at the persisted instant', async () => {
      const t = await make({ status: 'stopped', pendingStop: PEND(E1, '2026-11-08T09:30:00.000Z') })
      client.running.mockResolvedValue({ entry: tail })
      client.getEntry.mockResolvedValue(closed)
      const s = await t.reconcile()
      expect(bodies().at(-1)).toMatchObject({ id: E3, endedAt: '2026-11-08T09:30:00.000Z' })
      expect(s).toMatchObject({ status: 'stopped', pendingStop: { entryId: E3 } })
      expect(s).not.toHaveProperty('otherDevice')
    })

    it("stopped: a launch reconcile flags another machine's entry and keeps pendingStop", async () => {
      const pending = PEND(E1, '2026-11-08T09:30:00.000Z')
      const t = await make({ status: 'stopped', pendingStop: pending })
      client.running.mockResolvedValue({ entry: dto(E3, { startedAt: '2026-11-08T09:41:00.000Z' }) })
      expect(await t.reconcile()).toEqual({ status: 'stopped', otherDevice: 'elsewhere', pendingStop: pending })
      expect(entryOps()).toHaveLength(0)
    })

    it('running: the split tail is adopted, nothing is stopped', async () => {
      const t = await make(RUNNING)
      await pair(t, tail)
      expect(t.state()).toMatchObject({ status: 'running', entryId: E3, startedAt: tail.startedAt })
      expect(entryOps()).toHaveLength(0)
    })

    it('running: another machine\'s entry flags otherDevice, nothing is stopped', async () => {
      const t = await make(RUNNING)
      await pair(t, dto(E3, { startedAt: '2026-11-08T09:41:00.000Z', source: 'extension' }))
      expect(t.state()).toEqual({ status: 'stopped', otherDevice: 'stopped_here' })
      expect(entryOps()).toHaveLength(0)
    })

    it('running, launch reconcile: the own split tail is adopted', async () => {
      const t = await make(RUNNING)
      client.running.mockResolvedValue({ entry: tail })
      client.getEntry.mockResolvedValue(closed)
      expect(await t.reconcile()).toMatchObject({ status: 'running', entryId: E3 })
    })

    it("running, launch reconcile: another machine's timer started on the grid is never taken for the tail", async () => {
      const t = await make(RUNNING)
      // The office PC started at exactly 09:20, closing E1 there.
      client.running.mockResolvedValue({ entry: tail })
      client.getEntry.mockResolvedValue(dto(E1, { endedAt: '2026-11-08T09:20:00.000Z' }))
      expect(await t.reconcile()).toEqual({ status: 'stopped', otherDevice: 'stopped_here' })
      expect(client.getEntry).toHaveBeenCalledWith(E1)
      // E1 as stored can't be read: nothing is decided yet.
      const u = await make(RUNNING)
      client.getEntry.mockRejectedValue(new QuartNetworkError('offline'))
      expect(await u.reconcile()).toEqual(RUNNING)
    })

    it('running: the pair after a switch re-stops the old tail at the switch instant', async () => {
      const t = await make()
      await t.start(P1, null)
      now = new Date('2026-11-08T09:30:00.000Z')
      await t.switchTo(P2, null)
      await t.onSyncEvent({ type: 'entry_reconciled', entry: closed })
      await t.onSyncEvent(adopted(tail, closed))
      expect(bodies().at(-1)).toMatchObject({ id: E3, endedAt: '2026-11-08T09:30:00.000Z' })
      expect(t.state()).toMatchObject({ status: 'running', entryId: E2 })
    })
  })

  it('does not re-stop when stopped because of another device', async () => {
    const t = await make({ status: 'stopped', otherDevice: 'stopped_here' })
    await t.onSyncEvent(adopted(dto(E2)))
    expect(entryOps()).toHaveLength(0)
  })

  it('entry_reconciled with a closed entry for the running id stops locally', async () => {
    const t = await make(RUNNING)
    await t.onSyncEvent({ type: 'entry_reconciled', entry: dto(E2, { endedAt: T0 }) })
    expect(t.state().status).toBe('running')
    await t.onSyncEvent({ type: 'entry_reconciled', entry: dto(E1) })
    expect(t.state().status).toBe('running')
    await t.onSyncEvent({ type: 'entry_reconciled', entry: dto(E1, { endedAt: '2026-11-08T09:05:00.000Z' }) })
    expect(t.state()).toEqual({ status: 'stopped' })
  })
})

const opBody = (endedAt: string | null) => ({
  projectId: P1, taskId: null, startedAt: T0, endedAt, source: 'desktop' as const,
})

describe('TimerService without holding the lock on the network', () => {
  it('a Stop pressed during an in-flight reconcile uses the press instant', async () => {
    const t = await make()
    await t.start(P1, null)
    let release!: (r: RunningEntryResponse) => void
    client.running.mockReturnValue(new Promise((res) => (release = res)))
    client.getEntry.mockResolvedValue(dto(E1))
    now = new Date('2026-11-08T09:15:00.000Z')
    const r = t.reconcile()
    const stopped = await t.stop() // would hang if reconcile held the lock
    expect(stopped.status).toBe('stopped')
    now = new Date('2026-11-08T09:40:00.000Z')
    release({ entry: null })
    expect((await r).status).toBe('stopped') // the stale answer is dropped
    expect(bodies().at(-1)).toMatchObject({ id: E1, endedAt: '2026-11-08T09:15:00.000Z' })
  })

  it('an op acked during the fetch does not flag otherDevice', async () => {
    const t = await make()
    await t.start(P1, null)
    await t.stop(new Date('2026-11-08T09:30:00.000Z'))
    const before = t.state()
    client.running.mockImplementation(async () => {
      while (outbox.head()) await outbox.ack(outbox.head()!.id) // the engine sends both meanwhile
      return { entry: dto(E1) }
    })
    expect(await t.reconcile()).toBe(before)
    expect(t.state()).not.toHaveProperty('otherDevice')
  })

  it('start takes its instant when called, not when the lock frees', async () => {
    const t = await make()
    let release!: (r: RunningEntryResponse) => void
    client.running.mockReturnValue(new Promise((res) => (release = res)))
    const r = t.reconcile()
    const s = t.start(P1, null)
    now = new Date('2026-11-08T09:50:00.000Z')
    release({ entry: null })
    await r
    expect(await s).toMatchObject({ startedAt: T0 })
  })
})

describe('TimerService persistence', () => {
  it('a start committed to the outbox but not saved is running after load()', async () => {
    await outbox.enqueue({ kind: 'entry', entryId: E1, body: opBody(null) })
    const t = await make({ status: 'stopped' })
    expect(t.state()).toEqual({ status: 'running', entryId: E1, projectId: P1, taskId: null, startedAt: T0 })
    expect(saved.at(-1)).toEqual(t.state())
  })

  it('a stop committed but not saved is stopped after load()', async () => {
    await outbox.enqueue({ kind: 'entry', entryId: E1, body: opBody(null) })
    await outbox.enqueue({ kind: 'entry', entryId: E1, body: opBody('2026-11-08T09:30:00.000Z') })
    const t = await make(RUNNING)
    expect(t.state()).toEqual({
      status: 'stopped',
      pendingStop: { entryId: E1, at: '2026-11-08T09:30:00.000Z', projectId: P1, taskId: null },
    })
  })

  it('a failing save keeps state() in step with the outbox, tells listeners and rejects', async () => {
    const t = new TimerService({
      outbox,
      client: client as never,
      clock: { now: () => now },
      store: { load: async () => ({ status: 'stopped' }), save: async () => Promise.reject(new Error('disk full')) },
      newId: () => E1,
      platform: 'windows',
    })
    await t.load()
    const seen: TimerState[] = []
    t.onChange((s) => seen.push(s))
    await expect(t.start(P1, null)).rejects.toThrow('disk full')
    expect(entryOps()).toHaveLength(1)
    expect(t.state().status).toBe('running')
    expect(seen).toEqual([t.state()])
  })

  it('a throwing listener neither rejects the call nor skips later listeners', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const t = await make()
    const later = vi.fn()
    t.onChange(() => {
      throw new Error('boom')
    })
    t.onChange(later)
    await expect(t.start(P1, null)).resolves.toMatchObject({ status: 'running' })
    expect(later).toHaveBeenCalledTimes(1)
    expect(err).toHaveBeenCalled()
    err.mockRestore()
  })
})

describe('TimerService: queued ops, split entries and re-issued stops', () => {
  const tailB = dto(E2, { startedAt: '2026-11-08T10:40:00.000Z' })
  const adopted = (entry: EntryDto | null, staleEntry: EntryDto | null = null): SyncEvent => ({
    type: 'running_adopted',
    staleEntryId: E1,
    entry,
    staleEntry,
  })

  it('load(): a queued start with no later op for its id wins over a re-issued tail stop behind it', async () => {
    // switch A -> C, stop A refused, tail B re-stopped: queue [start C, stop B]
    await outbox.enqueue({ kind: 'entry', entryId: E3, body: { ...opBody(null), projectId: P2 } })
    await outbox.enqueue({ kind: 'entry', entryId: E2, body: opBody('2026-11-08T10:50:00.000Z') })
    const t = await make({ status: 'running', entryId: E3, projectId: P2, taskId: null, startedAt: T0 })
    expect(t.state()).toMatchObject({ status: 'running', entryId: E3 })
    const u = await make({ status: 'stopped' })
    expect(u.state()).toMatchObject({ status: 'running', entryId: E3, projectId: P2 })
  })

  it('load(): the saved running id\'s own last op still decides when no start is open', async () => {
    await outbox.enqueue({ kind: 'entry', entryId: E1, body: opBody(null) })
    await outbox.enqueue({ kind: 'entry', entryId: E1, body: opBody('2026-11-08T09:30:00.000Z') })
    await outbox.enqueue({ kind: 'entry', entryId: E2, body: opBody('2026-11-08T09:45:00.000Z') })
    const t = await make(RUNNING)
    expect(t.state()).toMatchObject({ status: 'stopped', pendingStop: { entryId: E1 } })
  })

  it('re-stops the tail of a split made by deleting the slot that holds the queued stop', async () => {
    // stop at 10:35 still queued; slot [10:30,10:40) deleted: A is cut, tail B starts at 10:40
    const t = await make({ status: 'stopped', pendingStop: PEND(E1, '2026-11-08T10:35:00.000Z') })
    await t.onSyncEvent(adopted(tailB, dto(E1, { endedAt: '2026-11-08T10:30:00.000Z' })))
    expect(bodies().at(-1)).toMatchObject({ id: E2, endedAt: '2026-11-08T10:40:01.000Z' })
    expect(t.state()).toMatchObject({ status: 'stopped', pendingStop: { entryId: E2 } })
    expect(t.state()).not.toHaveProperty('otherDevice')
  })

  it('re-stops the tail when several slots were cut while the stop was still queued', async () => {
    // stop at 10:35 still queued; [10:30, 11:00) cut on the web: A ends at 10:30, tail B runs from 11:00
    const t = await make({ status: 'stopped', pendingStop: PEND(E1, '2026-11-08T10:35:00.000Z') })
    await t.onSyncEvent(adopted(dto(E2, { startedAt: '2026-11-08T11:00:00.000Z' }), dto(E1, { endedAt: '2026-11-08T10:30:00.000Z' })))
    expect(bodies().at(-1)).toMatchObject({ id: E2, endedAt: '2026-11-08T11:00:01.000Z' })
    expect(t.state()).toMatchObject({ status: 'stopped', pendingStop: { entryId: E2 } })
  })

  it('a stop exactly on a boundary still matches its tail', async () => {
    const t = await make({ status: 'stopped', pendingStop: PEND(E1, '2026-11-08T10:30:00.000Z') })
    // The slot [10:20, 10:30) was deleted while the stop at 10:30 was still queued.
    await t.onSyncEvent(adopted(dto(E2, { startedAt: '2026-11-08T10:30:00.000Z' }), dto(E1, { endedAt: '2026-11-08T10:20:00.000Z' })))
    expect(bodies().at(-1)).toMatchObject({ id: E2 })
  })

  it('a repeated 422 leads to exactly one re-issue, then stopRejected', async () => {
    const t = await make({ status: 'stopped', pendingStop: PEND(E1, '2026-11-08T09:30:00.000Z') })
    const same = dto(E1, { startedAt: '2026-11-08T09:00:00.000Z' }) // stored entry still running
    await t.onSyncEvent(adopted(same))
    expect(entryOps()).toHaveLength(1)
    expect(t.state()).not.toHaveProperty('stopRejected')
    await t.onSyncEvent(adopted(same))
    await t.onSyncEvent(adopted(same))
    expect(entryOps()).toHaveLength(1)
    expect(t.state()).toMatchObject({ status: 'stopped', stopRejected: true, pendingStop: { entryId: E1 } })
    // the guard survives a restart
    const t2 = await make(saved.at(-1))
    await t2.onSyncEvent(adopted(same))
    expect(entryOps()).toHaveLength(1)
    expect(t2.state()).toMatchObject({ stopRejected: true })
    // a new start clears it
    await t2.start(P1, null)
    expect(JSON.stringify(t2.state())).not.toContain('stopRejected')
  })
})

describe('TimerService: an entry the server closed while nobody was here (another device, the company status)', () => {
  // E1 runs here from 09:00; the person left at 09:31 (the idle prompt is still open); the office
  // PC started at 10:00, which closed E1 there.
  const takenOver = dto(E1, { endedAt: '2026-11-08T10:00:00.000Z' })
  const office = dto(E2, { startedAt: '2026-11-08T10:00:00.000Z', source: 'extension' })
  const adopted = (entry: EntryDto | null, staleEntry: EntryDto | null): SyncEvent => ({
    type: 'running_adopted',
    staleEntryId: E1,
    entry,
    staleEntry,
  })

  it('reconcile: the stop goes out at the last sign of life, so the server shortens the entry', async () => {
    lastSeen = '2026-11-08T09:31:00.000Z'
    const t = await make(RUNNING)
    client.running.mockResolvedValue({ entry: office })
    client.getEntry.mockResolvedValue(takenOver)
    expect(await t.reconcile()).toEqual({
      status: 'stopped',
      otherDevice: 'stopped_here',
      pendingStop: { entryId: E1, at: '2026-11-08T09:31:00.000Z', projectId: P1, taskId: null },
    })
    expect(bodies()).toEqual([{ id: E1, ...opBody('2026-11-08T09:31:00.000Z') }])
  })

  it('a company status close with nothing running elsewhere: the same', async () => {
    lastSeen = '2026-11-08T09:31:00.000Z'
    const t = await make(RUNNING)
    client.running.mockResolvedValue({ entry: null })
    client.getEntry.mockResolvedValue(takenOver)
    expect(await t.reconcile()).toEqual({
      status: 'stopped',
      pendingStop: { entryId: E1, at: '2026-11-08T09:31:00.000Z', projectId: P1, taskId: null },
    })
    expect(bodies().map((b) => b?.endedAt)).toEqual(['2026-11-08T09:31:00.000Z'])
  })

  it('the sync pair (a refused change, then the adoption) sends the same stop', async () => {
    lastSeen = '2026-11-08T09:31:00.000Z'
    const t = await make(RUNNING)
    await t.onSyncEvent({ type: 'entry_reconciled', entry: takenOver })
    await t.onSyncEvent(adopted(office, takenOver))
    expect(t.state()).toMatchObject({ status: 'stopped', otherDevice: 'stopped_here', pendingStop: { at: '2026-11-08T09:31:00.000Z' } })
    expect(bodies().map((b) => b?.endedAt)).toEqual(['2026-11-08T09:31:00.000Z'])
  })

  it('nothing is sent when the device tracked until now, or the server closed it earlier anyway', async () => {
    // No prompt: the person was here; the takeover instant is the truth.
    const t = await make(RUNNING)
    client.running.mockResolvedValue({ entry: office })
    expect(await t.reconcile()).toEqual({ status: 'stopped', otherDevice: 'stopped_here' })
    expect(client.getEntry).not.toHaveBeenCalled()
    // The other device started before the person left this one: a stop at 09:31 would extend it.
    lastSeen = '2026-11-08T09:31:00.000Z'
    const u = await make(RUNNING)
    client.getEntry.mockResolvedValue(dto(E1, { endedAt: '2026-11-08T09:20:00.000Z' }))
    await u.onSyncEvent(adopted(office, dto(E1, { endedAt: '2026-11-08T09:20:00.000Z' })))
    expect(u.state()).toEqual({ status: 'stopped', otherDevice: 'stopped_here' })
    expect(entryOps()).toEqual([])
  })

  it('the stop is never before the start + 1 s', async () => {
    lastSeen = '2026-11-08T08:59:00.000Z'
    const t = await make(RUNNING)
    await t.onSyncEvent(adopted(office, takenOver))
    expect(bodies().map((b) => b?.endedAt)).toEqual(['2026-11-08T09:00:01.000Z'])
  })
})

describe('TimerService switch floor', () => {
  it('a switch in the same instant as the start is floored at startedAt + 1 s', async () => {
    const t = await make()
    await t.start(P1, null)
    const s = await t.switchTo(P2, null)
    expect(s).toMatchObject({ startedAt: '2026-11-08T09:00:01.000Z' })
    expect(bodies()[1]).toMatchObject({ id: E1, endedAt: '2026-11-08T09:00:01.000Z' })
  })
})

describe('createFileTimerStore', () => {
  it('rejects on read errors other than a missing file (a locked file is not "stopped")', async () => {
    const store = createFileTimerStore(dir) // a directory: EISDIR
    await expect(store.load()).rejects.toThrow()
  })

  it('retries a transient rename failure', async () => {
    const file = join(dir, 'retry.json')
    let n = 0
    const fs = {
      ...(await import('node:fs/promises')),
      rename: async (a: string, b: string) => {
        if (n++ < 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
        return (await import('node:fs/promises')).rename(a, b)
      },
    }
    await createFileTimerStore(file, fs as never).save(RUNNING)
    expect(n).toBe(3)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(RUNNING)
  })

  it('round-trips atomically and falls back to stopped', async () => {
    const file = join(dir, 'sub', 'timer.json')
    const store = createFileTimerStore(file)
    expect(await store.load()).toEqual({ status: 'stopped' })
    await store.save(RUNNING)
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(RUNNING)
    expect(await readdir(join(dir, 'sub'))).toEqual(['timer.json'])
    expect(await createFileTimerStore(file).load()).toEqual(RUNNING)
    await writeFile(file, '{nope')
    expect(await store.load()).toEqual({ status: 'stopped' })
  })

  it('a state saved by an older app (otherDevice: true) means this timer was stopped here', async () => {
    const file = join(dir, 'old.json')
    await writeFile(file, JSON.stringify({ status: 'stopped', otherDevice: true }))
    expect(await createFileTimerStore(file).load()).toEqual({ status: 'stopped', otherDevice: 'stopped_here' })
    await writeFile(file, JSON.stringify({ status: 'stopped', otherDevice: 'elsewhere' }))
    expect(await createFileTimerStore(file).load()).toEqual({ status: 'stopped', otherDevice: 'elsewhere' })
    await writeFile(file, JSON.stringify({ status: 'stopped', otherDevice: 'nope' }))
    expect(await createFileTimerStore(file).load()).toEqual({ status: 'stopped' })
  })
})
