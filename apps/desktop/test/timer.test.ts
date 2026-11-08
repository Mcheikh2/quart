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

/** A loaded service starting from `state`. */
const make = async (state: TimerState = { status: 'stopped' }) => {
  const t = new TimerService({
    outbox,
    client: client as never,
    clock: { now: () => now },
    store: { load: async () => state, save: async (s) => void saved.push(s) },
    newId: () => ids.shift() ?? 'x',
    platform: 'windows',
  })
  await t.load()
  return t
}
const entryOps = () => outbox.list().filter((o) => o.kind === 'entry')
const bodies = () => entryOps().map((o) => (o.kind === 'entry' ? { id: o.entryId, ...o.body } : null))
const RUNNING: TimerState = { status: 'running', entryId: E1, projectId: P1, taskId: null, startedAt: T0 }

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quart-timer-'))
  outbox = await Outbox.open(join(dir, 'outbox.json'))
  now = new Date(T0)
  ids = [E1, E2, E3]
  saved = []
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
      pendingStop: { entryId: E1, at: '2026-11-08T10:00:00.000Z' },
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
    expect(await t.reconcile()).toEqual({ status: 'stopped', otherDevice: true })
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
    const t = await make({ status: 'stopped', otherDevice: true })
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
  const adopted = (entry: EntryDto | null): SyncEvent => ({ type: 'running_adopted', staleEntryId: E1, entry })

  it('adopts a desktop entry replacing the stale local running id', async () => {
    const t = await make(RUNNING)
    await t.onSyncEvent(adopted(dto(E2, { projectId: P2, taskId: 'k', startedAt: '2026-11-08T08:00:00.000Z' })))
    expect(t.state()).toEqual({
      status: 'running', entryId: E2, projectId: P2, taskId: 'k', startedAt: '2026-11-08T08:00:00.000Z',
    })
    expect(saved.at(-1)).toEqual(t.state())
  })

  it('flags otherDevice when the adopted entry is not desktop or null', async () => {
    const t = await make(RUNNING)
    await t.onSyncEvent(adopted(dto(E2, { source: 'extension' })))
    expect(t.state()).toEqual({ status: 'stopped', otherDevice: true })
    expect(saved.at(-1)).toEqual(t.state())
    const u = await make(RUNNING)
    await u.onSyncEvent(adopted(null))
    expect(u.state()).toEqual({ status: 'stopped', otherDevice: true })
  })

  it('re-issues the stop for an adopted desktop entry when the user had stopped', async () => {
    const t = await make()
    await t.start(P1, null)
    now = new Date('2026-11-08T09:30:00.000Z')
    await t.stop()
    await t.onSyncEvent(adopted(dto(E2, { startedAt: '2026-11-08T09:10:00.000Z' })))
    expect(bodies().at(-1)).toMatchObject({
      id: E2, startedAt: '2026-11-08T09:10:00.000Z', endedAt: '2026-11-08T09:30:00.000Z',
    })
    expect(t.state()).toMatchObject({ status: 'stopped' })
  })

  it('after a restart, a re-issued stop uses the persisted stop instant', async () => {
    const t = await make()
    await t.start(P1, null)
    await t.stop(new Date('2026-11-08T09:30:00.000Z'))
    const t2 = await make(saved.at(-1)) // restart: in-memory stops are gone
    now = new Date('2026-11-08T12:00:00.000Z')
    await t2.onSyncEvent(adopted(dto(E2, { startedAt: '2026-11-08T09:10:00.000Z' })))
    expect(bodies().at(-1)).toMatchObject({ id: E2, endedAt: '2026-11-08T09:30:00.000Z' })
  })

  it('floors a re-issued stop at startedAt + 1 s', async () => {
    const t = await make({ status: 'stopped', pendingStop: { entryId: E1, at: '2026-11-08T09:00:00.000Z' } })
    await t.onSyncEvent(adopted(dto(E2, { startedAt: '2026-11-08T09:10:00.000Z' })))
    expect(bodies().at(-1)).toMatchObject({ endedAt: '2026-11-08T09:10:01.000Z' })
  })

  it('clears the pending stop once the stop is confirmed or something new starts', async () => {
    const t = await make()
    await t.start(P1, null)
    await t.stop(new Date('2026-11-08T09:30:00.000Z'))
    await t.onSyncEvent({ type: 'entry_reconciled', entry: dto(E1, { endedAt: '2026-11-08T09:30:00.000Z' }) })
    expect(t.state()).toEqual({ status: 'stopped' })
    expect(saved.at(-1)).toEqual({ status: 'stopped' })
    const u = await make({ status: 'stopped', pendingStop: { entryId: E1, at: T0 } })
    await u.start(P2, null)
    expect(u.state().status).toBe('running')
    expect(JSON.stringify(u.state())).not.toContain('pendingStop')
  })

  it('re-issues the stop after a restart too (stopped, not other-device)', async () => {
    const t = await make({ status: 'stopped' })
    now = new Date('2026-11-08T09:45:00.000Z')
    await t.onSyncEvent(adopted(dto(E2)))
    expect(bodies().at(-1)).toMatchObject({ id: E2, endedAt: '2026-11-08T09:45:00.000Z' })
  })

  it('does not re-stop when stopped because of another device', async () => {
    const t = await make({ status: 'stopped', otherDevice: true })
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

describe('createFileTimerStore', () => {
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
})
