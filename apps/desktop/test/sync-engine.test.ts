import { mkdtemp, readdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BlockUpload, EntryDto, EntryUpsert } from '@quart/shared'
import { QuartApiError, QuartNetworkError, QuartValidationError } from '../src/main/api/errors'
import { Outbox, type NewOutboxOp, type OutboxOp } from '../src/main/sync/outbox'
import { isSplitTail, SyncEngine, type SyncClient, type SyncEvent } from '../src/main/sync/sync-engine'

const E1 = '11111111-1111-4111-8111-111111111111'
const E2 = '22222222-2222-4222-8222-222222222222'
const E3 = '33333333-3333-4333-8333-333333333333'
const P1 = '44444444-4444-4444-8444-444444444444'
const S1 = '55555555-5555-4555-8555-555555555555'
const DAY = '2026-11-08'
const MIN = 60_000

const upsert = (over: Partial<EntryUpsert> = {}): EntryUpsert => ({
  projectId: P1,
  taskId: null,
  startedAt: '2026-11-08T09:00:00.000Z',
  endedAt: null,
  source: 'desktop',
  ...over,
})
const dto = (id: string, over: Partial<EntryDto> = {}): EntryDto => ({ ...upsert(), id, workDay: DAY, ...over })
const block = (entryId: string, blockStart: string): BlockUpload => ({
  entryId,
  blockStart,
  trackedSeconds: 600,
  activeSeconds: 300,
  keyboardSeconds: 100,
  mouseSeconds: 250,
  idleSeconds: 0,
  apps: [{ kind: 'app', name: 'Code', seconds: 600 }],
})
const entryOp = (entryId: string, body: EntryUpsert = upsert(), id?: string): NewOutboxOp => ({
  ...(id ? { id } : {}),
  kind: 'entry',
  entryId,
  body,
})
const blocksOp = (blocks: BlockUpload[], id?: string): NewOutboxOp => ({ ...(id ? { id } : {}), kind: 'blocks', blocks })
const at = (hhmm: string) => `2026-11-08T${hhmm}:00.000Z`

function makeClient() {
  return {
    upsertEntry: vi.fn<SyncClient['upsertEntry']>(async (id, body) => ({ ...body, id, workDay: DAY })),
    getEntry: vi.fn<SyncClient['getEntry']>(async () => {
      throw new QuartApiError(404, 'not_found')
    }),
    running: vi.fn<SyncClient['running']>(async () => ({ entry: null })),
    uploadBlocks: vi.fn<SyncClient['uploadBlocks']>(async (blocks) => ({ accepted: blocks.length, rejected: [] })),
    requestScreenshotUpload: vi.fn<SyncClient['requestScreenshotUpload']>(async () => ({
      upload: { url: 'https://store.test/full', headers: { 'content-type': 'image/webp' } },
      thumbUpload: { url: 'https://store.test/thumb', headers: { 'content-type': 'image/webp' } },
    })),
    putObject: vi.fn<SyncClient['putObject']>(async () => undefined),
    registerScreenshot: vi.fn<SyncClient['registerScreenshot']>(async (req) => ({
      id: req.screenshotId,
      blockStart: req.blockStart,
      takenAt: req.takenAt,
      blurred: req.blurred,
      thumbUrl: 'https://store.test/thumb?signed',
      deletable: false,
    })),
  }
}
type FakeClient = ReturnType<typeof makeClient>

let dir: string
let file: string
let t: number
const clock = { now: () => new Date(t) }

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quart-sync-'))
  file = join(dir, 'outbox.json')
  t = Date.parse('2026-11-08T10:00:00.000Z')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function setup(opts: { outbox?: Outbox; client?: FakeClient } = {}) {
  const outbox = opts.outbox ?? (await Outbox.open(file))
  const client = opts.client ?? makeClient()
  const events: SyncEvent[] = []
  const engine = new SyncEngine({
    outbox,
    client,
    clock,
    onEvent: (e) => events.push(e),
    readFile: async (p) => new Uint8Array(await readFile(p)),
    removeFile: (p) => rm(p, { force: true }),
  })
  return { outbox, client, events, engine }
}

const ids = (box: Outbox) => box.list().map((o) => o.id)
const blocksOf = (op: OutboxOp | undefined) => (op?.kind === 'blocks' ? op.blocks : [])

describe('SyncEngine', () => {
  it('outbox survives restart and resends in order', async () => {
    const first = await Outbox.open(file)
    await first.enqueue(entryOp(E1, upsert(), 'op-1'))
    await first.enqueue(blocksOp([block(E1, at('09:00'))], 'op-2'))
    await first.enqueue(entryOp(E1, upsert({ endedAt: at('09:30') }), 'op-3'))
    // The app is killed here; the next launch opens the same file.
    const { outbox, client, engine } = await setup({ outbox: await Outbox.open(file) })
    const order: string[] = []
    client.upsertEntry.mockImplementation(async (id, body) => {
      order.push(`entry ${body.endedAt ?? 'running'}`)
      return { ...body, id, workDay: DAY }
    })
    client.uploadBlocks.mockImplementation(async (blocks) => {
      order.push(`blocks ${blocks.length}`)
      return { accepted: blocks.length, rejected: [] }
    })
    expect(await engine.tick()).toBe('progress')
    expect(await engine.tick()).toBe('progress')
    expect(await engine.tick()).toBe('progress')
    expect(await engine.tick()).toBe('idle')
    expect(order).toEqual(['entry running', 'blocks 1', `entry ${at('09:30')}`])
    expect(outbox.size()).toBe(0)
    expect((await Outbox.open(file)).size()).toBe(0) // nothing is sent twice after another restart
  })

  it('network error backs off exponentially and caps at 300 s', async () => {
    const { outbox, client, engine } = await setup()
    await outbox.enqueue(entryOp(E1))
    await outbox.enqueue(entryOp(E2, upsert({ startedAt: at('09:30') })))
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    const delays: number[] = []
    for (let i = 0; i < 12; i++) {
      expect(await engine.tick()).toBe('backoff')
      const next = Date.parse(outbox.head()!.nextAttemptAt)
      delays.push((next - t) / 1000)
      // Not due yet: nothing is sent, and the op behind it waits too.
      t = next - 1
      expect(await engine.tick()).toBe('backoff')
      t = next
    }
    expect(delays).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300])
    expect(client.upsertEntry).toHaveBeenCalledTimes(12)
    expect(client.upsertEntry.mock.calls.every(([id]) => id === E1)).toBe(true)
    expect(outbox.head()!.attempts).toBe(12)

    client.upsertEntry.mockImplementation(async (id, body) => ({ ...body, id, workDay: DAY }))
    expect(await engine.tick()).toBe('progress')
    // Backoff belongs to the head op: the next one goes at once.
    expect(await engine.tick()).toBe('progress')
    expect(outbox.size()).toBe(0)
  })

  it('5xx, 408 and 429 back off; the op is kept', async () => {
    const { outbox, client, engine, events } = await setup()
    await outbox.enqueue(entryOp(E1))
    for (const status of [500, 503, 408, 429]) {
      client.upsertEntry.mockRejectedValueOnce(new QuartApiError(status, 'unknown'))
      expect(await engine.tick()).toBe('backoff')
      t = Date.parse(outbox.head()!.nextAttemptAt)
    }
    expect(outbox.head()!.attempts).toBe(4)
    expect(events).toEqual([])
  })

  it("a 4xx that didn't come from our API (no {error} code) backs off; the op is kept", async () => {
    const { outbox, client, engine, events } = await setup()
    await outbox.enqueue(entryOp(E1))
    await outbox.enqueue(blocksOp([block(E1, at('09:40'))]))
    // A CDN/WAF 403, an edge HTML 404, a proxy 407, a gateway 422 page: none of them is a verdict.
    for (const status of [403, 404, 407, 422]) {
      client.upsertEntry.mockRejectedValueOnce(new QuartApiError(status, 'unknown'))
      expect(await engine.tick()).toBe('backoff')
      t = Date.parse(outbox.head()!.nextAttemptAt)
    }
    // Same during a reconciliation: an edge 404 for getEntry isn't "the entry doesn't exist".
    client.upsertEntry.mockRejectedValueOnce(new QuartApiError(409, 'entry_closed'))
    client.getEntry.mockRejectedValueOnce(new QuartApiError(404, 'unknown'))
    expect(await engine.tick()).toBe('backoff')
    t = Date.parse(outbox.head()!.nextAttemptAt)
    expect(outbox.size()).toBe(2)
    expect(outbox.head()).toMatchObject({ kind: 'entry', attempts: 5 })
    expect(events).toEqual([])
    expect(await engine.tick()).toBe('progress') // once the path is clear, it goes out
    expect(await engine.tick()).toBe('progress')
    expect(outbox.size()).toBe(0)
  })

  it('wake() lets the next tick retry the head op at once', async () => {
    const { outbox, client, engine } = await setup()
    engine.wake() // nothing queued: harmless
    expect(await engine.tick()).toBe('idle')
    await outbox.enqueue(entryOp(E1))
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    for (let i = 0; i < 6; i++) {
      expect(await engine.tick()).toBe('backoff')
      t = Date.parse(outbox.head()!.nextAttemptAt)
    }
    expect(await engine.tick()).toBe('backoff') // waits 64 s now
    expect(client.upsertEntry).toHaveBeenCalledTimes(7)
    expect(await engine.tick()).toBe('backoff')
    expect(client.upsertEntry).toHaveBeenCalledTimes(7) // not due: nothing sent

    // The network is back (or the machine resumed): the orchestrator wakes the engine.
    client.upsertEntry.mockImplementation(async (id, body) => ({ ...body, id, workDay: DAY }))
    engine.wake()
    expect(await engine.tick()).toBe('progress')
    expect(client.upsertEntry).toHaveBeenCalledTimes(8)
    expect(outbox.size()).toBe(0)
  })

  it('wake() does not lift a pause', async () => {
    const { outbox, client, engine } = await setup()
    await outbox.enqueue(entryOp(E1))
    client.upsertEntry.mockRejectedValueOnce(new QuartApiError(401, 'unauthorized'))
    expect(await engine.tick()).toBe('paused')
    engine.wake()
    expect(await engine.tick()).toBe('paused')
    expect(client.upsertEntry).toHaveBeenCalledTimes(1)
  })

  it('a non-JSON 2xx (captive portal) is retried, never taken as success', async () => {
    const { outbox, client, engine, events } = await setup()
    await outbox.enqueue(blocksOp([block(E1, at('09:40'))]))
    await outbox.enqueue(entryOp(E1))
    client.uploadBlocks.mockResolvedValueOnce(null as never)
    expect(await engine.tick()).toBe('backoff')
    expect(outbox.size()).toBe(2)
    await outbox.ack(outbox.head()!.id)
    client.upsertEntry.mockResolvedValueOnce(null as never)
    expect(await engine.tick()).toBe('backoff')
    expect(outbox.head()).toMatchObject({ kind: 'entry', attempts: 1 })
    expect(events).toEqual([])
  })

  it('a clock moved back never strands the head op behind a far-away retry', async () => {
    const { outbox, client, engine } = await setup()
    await outbox.enqueue(entryOp(E1))
    client.upsertEntry.mockRejectedValueOnce(new QuartNetworkError('offline'))
    expect(await engine.tick()).toBe('backoff')
    t -= 24 * 60 * MIN // the user set the clock back a day
    expect(await engine.tick()).toBe('progress')
    expect(outbox.size()).toBe(0)
  })

  it('concurrent ticks send the head op once', async () => {
    const { outbox, client, engine } = await setup()
    await outbox.enqueue(entryOp(E1))
    const [a, b] = await Promise.all([engine.tick(), engine.tick()])
    expect([a, b]).toEqual(['progress', 'progress'])
    expect(client.upsertEntry).toHaveBeenCalledTimes(1)
  })

  it('a 401 or read-only answer to a request sent before resume() does not pause the engine again', async () => {
    for (const refusal of [new QuartApiError(401, 'unauthorized'), new QuartApiError(403, 'company_read_only')]) {
      const { outbox, client, engine, events } = await setup({ outbox: await Outbox.open(join(dir, `${refusal.status}.json`)) })
      await outbox.enqueue(entryOp(E1))
      let answer!: () => void
      client.upsertEntry.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            answer = () => reject(refusal)
          }),
      )
      const sent = engine.tick() // under the session that is ending
      await vi.waitFor(() => expect(client.upsertEntry).toHaveBeenCalled())
      engine.resume() // a new sign-in (or the company can write again)
      answer()
      expect(await sent).toBe('backoff')
      expect(events).toEqual([])
      // Still running: the op goes out again at once, under the new session.
      expect(await engine.tick()).toBe('progress')
      expect(outbox.size()).toBe(0)
    }
  })

  describe('entry ops', () => {
    it('entry_closed drops op and reconciles', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1, upsert({ endedAt: at('09:50') })))
      await outbox.enqueue(entryOp(E3, upsert({ startedAt: at('09:50') })))
      const stored = dto(E1, { endedAt: at('09:30') })
      const running = dto(E2, { startedAt: at('09:40') })
      client.upsertEntry.mockRejectedValueOnce(new QuartApiError(409, 'entry_closed'))
      client.getEntry.mockResolvedValueOnce(stored)
      client.running.mockResolvedValueOnce({ entry: running })
      expect(await engine.tick()).toBe('progress')
      expect(client.getEntry).toHaveBeenCalledWith(E1)
      expect(events).toEqual([
        { type: 'dropped', reason: 'entry_closed', count: 1 },
        { type: 'entry_reconciled', entry: stored },
        { type: 'running_adopted', staleEntryId: E1, entry: running, staleEntry: stored },
      ])
      expect(outbox.size()).toBe(1)
      expect(outbox.head()).toMatchObject({ kind: 'entry', entryId: E3 })
      // Both are held by the server: later ops for them are never backfill-dropped.
      expect(outbox.isEntryAccepted(E1)).toBe(true)
      expect(outbox.isEntryAccepted(E2)).toBe(true)
    })

    it('a closed answer to a running upsert reconciles like entry_closed', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1, upsert({ projectId: E3 }))) // re-label of the running entry
      const stored = dto(E1, { endedAt: at('09:30') })
      client.upsertEntry.mockResolvedValueOnce(stored)
      expect(await engine.tick()).toBe('progress')
      expect(client.getEntry).not.toHaveBeenCalled()
      expect(client.running).toHaveBeenCalledTimes(1)
      expect(events).toEqual([
        { type: 'dropped', reason: 'entry_closed', count: 1 },
        { type: 'entry_reconciled', entry: stored },
        { type: 'running_adopted', staleEntryId: E1, entry: null, staleEntry: stored },
      ])
      expect(outbox.size()).toBe(0)
    })

    it('a closed answer to a stop is a plain success', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1, upsert({ endedAt: at('09:30') })))
      expect(await engine.tick()).toBe('progress')
      expect(client.running).not.toHaveBeenCalled()
      expect(events).toEqual([])
      expect(outbox.size()).toBe(0)
    })

    it('422 validation on its own entry drops the op and adopts the running entry', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1, upsert({ endedAt: at('09:50') })))
      // A screenshot deletion trimmed the running entry at its start: the old startedAt is refused.
      const trimmed = dto(E1, { startedAt: at('09:10') })
      client.upsertEntry.mockRejectedValueOnce(new QuartApiError(422, 'validation'))
      client.getEntry.mockResolvedValueOnce(trimmed)
      client.running.mockResolvedValueOnce({ entry: trimmed })
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([
        { type: 'dropped', reason: 'validation', count: 1 },
        { type: 'entry_reconciled', entry: trimmed },
        { type: 'running_adopted', staleEntryId: E1, entry: trimmed, staleEntry: trimmed },
      ])
      expect(outbox.size()).toBe(0)
    })

    it('422 for an entry the server never stored still adopts the running state', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1))
      client.upsertEntry.mockRejectedValueOnce(new QuartApiError(422, 'validation'))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([
        { type: 'dropped', reason: 'validation', count: 1 },
        { type: 'running_adopted', staleEntryId: E1, entry: null, staleEntry: null },
      ])
    })

    it('a failed reconciliation request keeps the op for a retry', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1, upsert({ endedAt: at('09:50') })))
      client.upsertEntry.mockRejectedValueOnce(new QuartApiError(409, 'entry_closed'))
      client.running.mockRejectedValueOnce(new QuartNetworkError('offline'))
      expect(await engine.tick()).toBe('backoff')
      expect(events).toEqual([])
      expect(outbox.head()).toMatchObject({ entryId: E1, attempts: 1 })
    })

    it('overlap drops the op and reports it', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1))
      client.upsertEntry.mockRejectedValueOnce(new QuartApiError(409, 'overlap'))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([{ type: 'dropped', reason: 'overlap', count: 1 }])
      expect(client.running).not.toHaveBeenCalled()
      expect(outbox.size()).toBe(0)
    })

    it('a stop of an entry the server accepted is sent even 8 days after its start', async () => {
      const startedAt = new Date(t - 60 * MIN).toISOString()
      const first = await setup()
      await first.outbox.enqueue(entryOp(E1, upsert({ startedAt })))
      expect(await first.engine.tick()).toBe('progress')
      // The machine slept for 8 days; the app restarts and the timer is stopped.
      t += 8 * 24 * 60 * MIN
      const { outbox, client, engine, events } = await setup({ outbox: await Outbox.open(file) })
      expect(outbox.isEntryAccepted(E1)).toBe(true)
      await outbox.enqueue(entryOp(E1, upsert({ startedAt, endedAt: new Date(t).toISOString() })))
      expect(await engine.tick()).toBe('progress')
      expect(client.upsertEntry).toHaveBeenCalledTimes(1) // the server clamps it at 24 h
      expect(events).toEqual([])
      expect(outbox.size()).toBe(0)
    })

    it('entries the server never accepted, older than the backfill window, are dropped with a notice', async () => {
      const { outbox, client, engine, events } = await setup()
      const week = 7 * 24 * 60 * MIN
      expect(outbox.isEntryAccepted(E1)).toBe(false)
      await outbox.enqueue(entryOp(E1, upsert({ startedAt: new Date(t - 8 * 24 * 60 * MIN).toISOString() })))
      await outbox.enqueue(entryOp(E3, upsert({ startedAt: new Date(t - week - 1).toISOString() })))
      await outbox.enqueue(entryOp(E2, upsert({ startedAt: new Date(t - week).toISOString() })))
      expect(await engine.tick()).toBe('progress')
      expect(await engine.tick()).toBe('progress')
      expect(client.upsertEntry).not.toHaveBeenCalled()
      expect(events).toEqual([
        { type: 'dropped', reason: 'backfill_window', count: 1 },
        { type: 'dropped', reason: 'backfill_window', count: 1 },
      ])
      // Exactly 7 days back is still inside the window and goes out.
      expect(await engine.tick()).toBe('progress')
      expect(client.upsertEntry).toHaveBeenCalledTimes(1)
      expect(client.upsertEntry.mock.calls[0]![0]).toBe(E2)
      expect(outbox.size()).toBe(0)
    })

    it('a local validation failure drops the op and never retries it', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1, upsert({ projectId: 'not-an-id' })))
      client.upsertEntry.mockRejectedValueOnce(new QuartValidationError('Invalid entry'))
      expect(await engine.tick()).toBe('progress')
      expect(await engine.tick()).toBe('idle')
      expect(client.upsertEntry).toHaveBeenCalledTimes(1)
      expect(events).toEqual([{ type: 'dropped', reason: 'validation', count: 1 }])
    })

    it('an unknown 4xx drops the op as validation (no endless retry)', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(entryOp(E1))
      client.upsertEntry.mockRejectedValueOnce(new QuartApiError(404, 'not_found'))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([{ type: 'dropped', reason: 'validation', count: 1 }])
      expect(outbox.size()).toBe(0)
    })
  })

  describe('blocks', () => {
    it('rejected blocks are dropped and reported', async () => {
      const { outbox, client, engine, events } = await setup()
      const blocks = [
        block(E1, at('09:00')), // stale future-block rejection: past the retry horizon
        block(E1, at('09:10')),
        block(E1, at('09:20')),
        block(E2, at('09:30')),
        block(E1, at('09:40')),
      ]
      await outbox.enqueue(blocksOp(blocks))
      client.uploadBlocks.mockResolvedValueOnce({
        accepted: 1,
        rejected: [
          { index: 0, code: 'validation' },
          { index: 1, code: 'block_outside_entry' },
          { index: 2, code: 'block_outside_entry' },
          { index: 3, code: 'not_found' },
        ],
      })
      expect(await engine.tick()).toBe('progress')
      expect(client.uploadBlocks).toHaveBeenCalledWith(blocks)
      expect(events).toEqual([
        { type: 'dropped', reason: 'validation', count: 1 },
        { type: 'dropped', reason: 'block_outside_entry', count: 2 },
        { type: 'dropped', reason: 'not_found', count: 1 },
        { type: 'running_adopted', staleEntryId: E1, entry: null, staleEntry: null },
      ])
      expect(outbox.size()).toBe(0) // acked once the response arrived
    })

    it('block_outside_entry: blocks the running entry meets are re-sent under its id, at the head, in order', async () => {
      t = Date.parse(at('10:05'))
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(
        blocksOp([block(E1, at('09:20')), block(E1, at('09:30')), block(E1, at('09:40')), block(E1, at('09:50'))], 'A'),
      )
      await outbox.enqueue(blocksOp([block(E1, at('10:00'))], 'B'))
      await outbox.enqueue(entryOp(E3, upsert({ startedAt: at('10:04') }), 'C'))
      // A screenshot deletion cut [09:30, 09:40) out of E1: E1 now ends at 09:30, E2 runs from 09:40.
      const tail = dto(E2, { startedAt: at('09:40') })
      client.uploadBlocks.mockResolvedValueOnce({
        accepted: 1,
        rejected: [
          { index: 1, code: 'block_outside_entry' },
          { index: 2, code: 'block_outside_entry' },
          { index: 3, code: 'block_outside_entry' },
        ],
      })
      client.running.mockResolvedValueOnce({ entry: tail })
      client.getEntry.mockResolvedValueOnce(dto(E1, { endedAt: at('09:30') }))
      expect(await engine.tick()).toBe('progress')

      expect(events).toEqual([
        { type: 'dropped', reason: 'block_outside_entry', count: 1 }, // the cut slot's own block
        { type: 'running_adopted', staleEntryId: E1, entry: tail, staleEntry: dto(E1, { endedAt: at('09:30') }) },
      ])
      const [head, second, third] = outbox.list()
      expect(blocksOf(head).map((b) => [b.entryId, b.blockStart])).toEqual([
        [E2, at('09:40')],
        [E2, at('09:50')],
      ])
      expect(head!.nextAttemptAt <= new Date(t).toISOString()).toBe(true)
      // The later queued block of the old entry follows it to the running one.
      expect(second!.id).toBe('B')
      expect(blocksOf(second).map((b) => b.entryId)).toEqual([E2])
      expect(third!.id).toBe('C')

      expect(outbox.isEntryAccepted(E2)).toBe(true) // the server holds the running entry

      expect(await engine.tick()).toBe('progress')
      expect(client.uploadBlocks.mock.calls[1]![0].map((b) => b.entryId)).toEqual([E2, E2])
    })

    it("block_outside_entry: a running entry that isn't the desktop's never takes the blocks", async () => {
      t = Date.parse(at('10:05'))
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:40')), block(E1, at('09:50'))], 'A'))
      await outbox.enqueue(blocksOp([block(E1, at('10:00'))], 'B'))
      // The browser extension started a timer at 09:38, which closed E1 there.
      const other = dto(E2, { startedAt: '2026-11-08T09:38:00.000Z', source: 'extension' })
      client.uploadBlocks.mockResolvedValueOnce({
        accepted: 0,
        rejected: [
          { index: 0, code: 'block_outside_entry' },
          { index: 1, code: 'block_outside_entry' },
        ],
      })
      client.running.mockResolvedValueOnce({ entry: other })
      client.getEntry.mockResolvedValueOnce(dto(E1, { endedAt: '2026-11-08T09:38:00.000Z' }))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([
        { type: 'dropped', reason: 'block_outside_entry', count: 3 },
        { type: 'running_adopted', staleEntryId: E1, entry: other, staleEntry: dto(E1, { endedAt: '2026-11-08T09:38:00.000Z' }) },
      ])
      expect(outbox.size()).toBe(0)
      expect(client.uploadBlocks).toHaveBeenCalledTimes(1)
    })

    it("block_outside_entry: another machine's desktop timer never takes this device's blocks", async () => {
      t = Date.parse(at('10:45'))
      // Sara walked to the office PC and started there: at 09:38 (closing E1 at 09:38), or exactly
      // on a boundary (closing it there), or on the next boundary after E1 stopped, on another task.
      for (const [otherStart, e1End, over] of [
        ['2026-11-08T09:38:00.000Z', '2026-11-08T09:38:00.000Z', {}],
        [at('09:40'), at('09:40'), {}],
        [at('09:40'), at('09:30'), { taskId: E3 }],
        [at('09:40'), at('09:30'), { source: 'extension' as const }],
      ] as const) {
        const { outbox, client, engine, events } = await setup({ outbox: await Outbox.open(join(dir, `o-${e1End.slice(11, 13)}-${e1End.slice(14, 16)}-${otherStart.slice(14, 16)}-${Object.keys(over).join('')}.json`)) })
        await outbox.enqueue(blocksOp([block(E1, at('09:40')), block(E1, at('09:50'))], 'A'))
        await outbox.enqueue(blocksOp([block(E1, at('10:00'))], 'B'))
        const office = dto(E2, { startedAt: otherStart, ...over })
        client.uploadBlocks.mockResolvedValueOnce({
          accepted: 0,
          rejected: [
            { index: 0, code: 'block_outside_entry' },
            { index: 1, code: 'block_outside_entry' },
          ],
        })
        client.running.mockResolvedValueOnce({ entry: office })
        client.getEntry.mockResolvedValueOnce(dto(E1, { endedAt: e1End }))
        expect(await engine.tick()).toBe('progress')
        expect(events).toEqual([
          { type: 'dropped', reason: 'block_outside_entry', count: 3 },
          { type: 'running_adopted', staleEntryId: E1, entry: office, staleEntry: dto(E1, { endedAt: e1End }) },
        ])
        expect(outbox.size()).toBe(0)
        expect(client.uploadBlocks).toHaveBeenCalledTimes(1)
      }
    })

    it('isSplitTail: a whole number of cut slots between the old entry and the tail, never none', () => {
      const old = dto(E1, { endedAt: at('09:30') })
      const tailAfter = (minutes: number, over: Partial<EntryDto> = {}) =>
        dto(E2, { startedAt: new Date(Date.parse(at('09:30')) + minutes * MIN).toISOString(), ...over })
      // One slot cut by a deletion, two or three cut one after the other (or by an admin on the web).
      for (const k of [1, 2, 3]) expect(isSplitTail(tailAfter(10 * k), old)).toBe(true)
      // A takeover: another device's start closed the old entry right there, no gap.
      expect(isSplitTail(tailAfter(0), old)).toBe(false)
      // Not a whole number of slots, before the end, another task or source, or not running.
      expect(isSplitTail(tailAfter(15), old)).toBe(false)
      expect(isSplitTail(tailAfter(-10), old)).toBe(false)
      expect(isSplitTail(tailAfter(10, { taskId: E3 }), old)).toBe(false)
      expect(isSplitTail(tailAfter(10, { source: 'extension' }), old)).toBe(false)
      expect(isSplitTail(tailAfter(10, { endedAt: at('09:50') }), old)).toBe(false)
      expect(isSplitTail(tailAfter(10), dto(E1))).toBe(false) // the old entry still runs
    })

    it('block_outside_entry: blocks go to a tail two cut slots later too', async () => {
      t = Date.parse(at('10:05'))
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:30')), block(E1, at('09:40')), block(E1, at('09:50'))], 'A'))
      // Two slots, [09:30, 09:50), were cut out of E1: it ends at 09:30, its tail E2 runs from 09:50.
      const tail = dto(E2, { startedAt: at('09:50') })
      client.uploadBlocks.mockResolvedValueOnce({
        accepted: 0,
        rejected: [0, 1, 2].map((index) => ({ index, code: 'block_outside_entry' as const })),
      })
      client.running.mockResolvedValueOnce({ entry: tail })
      client.getEntry.mockResolvedValueOnce(dto(E1, { endedAt: at('09:30') }))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([
        { type: 'dropped', reason: 'block_outside_entry', count: 2 }, // the cut slots' own blocks
        { type: 'running_adopted', staleEntryId: E1, entry: tail, staleEntry: dto(E1, { endedAt: at('09:30') }) },
      ])
      expect(blocksOf(outbox.head()).map((b) => [b.entryId, b.blockStart])).toEqual([[E2, at('09:50')]])
    })

    it('block_outside_entry: the stale entry must be known before any block moves', async () => {
      t = Date.parse(at('10:05'))
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:40'))], 'A'))
      client.uploadBlocks.mockResolvedValueOnce({ accepted: 0, rejected: [{ index: 0, code: 'block_outside_entry' }] })
      client.running.mockResolvedValueOnce({ entry: dto(E2, { startedAt: at('09:40') }) })
      client.getEntry.mockRejectedValueOnce(new QuartNetworkError('offline'))
      expect(await engine.tick()).toBe('backoff')
      expect(events).toEqual([])
      expect(blocksOf(outbox.head()).map((b) => b.entryId)).toEqual([E1])
    })

    it('block_outside_entry with no running entry that meets them drops them and later blocks past the stored end', async () => {
      t = Date.parse(at('10:30'))
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:40')), block(E1, at('09:50'))], 'A'))
      await outbox.enqueue(blocksOp([block(E1, at('09:20')), block(E1, at('10:00')), block(E2, at('10:10'))], 'B'))
      await outbox.enqueue(blocksOp([block(E1, at('10:20'))], 'C'))
      // Another device started a timer at 09:35, which closed E1 there.
      client.uploadBlocks.mockResolvedValueOnce({
        accepted: 0,
        rejected: [
          { index: 0, code: 'block_outside_entry' },
          { index: 1, code: 'block_outside_entry' },
        ],
      })
      client.running.mockResolvedValueOnce({ entry: null })
      client.getEntry.mockResolvedValueOnce(dto(E1, { endedAt: at('09:35') }))
      expect(await engine.tick()).toBe('progress')
      expect(client.getEntry).toHaveBeenCalledWith(E1)
      expect(events).toEqual([
        { type: 'dropped', reason: 'block_outside_entry', count: 4 },
        { type: 'running_adopted', staleEntryId: E1, entry: null, staleEntry: dto(E1, { endedAt: at('09:35') }) },
      ])
      expect(ids(outbox)).toEqual(['B'])
      expect(blocksOf(outbox.head()).map((b) => [b.entryId, b.blockStart])).toEqual([
        [E1, at('09:20')],
        [E2, at('10:10')],
      ])
    })

    it('a block the running entry already is never loops back to it', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:00'))]))
      // Trimmed at its start: E1 still runs, now from 09:20, so the 09:00 block lies outside it.
      const trimmed = dto(E1, { startedAt: at('09:20') })
      client.uploadBlocks.mockResolvedValueOnce({ accepted: 0, rejected: [{ index: 0, code: 'block_outside_entry' }] })
      client.running.mockResolvedValueOnce({ entry: trimmed })
      client.getEntry.mockResolvedValueOnce(trimmed)
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([
        { type: 'dropped', reason: 'block_outside_entry', count: 1 },
        { type: 'running_adopted', staleEntryId: E1, entry: trimmed, staleEntry: trimmed },
      ])
      expect(outbox.size()).toBe(0)
    })

    it('a block starting far ahead of the device clock is dropped on the first rejection', async () => {
      const { outbox, client, engine, events } = await setup()
      // Flushed while the clock was a day ahead, then the clock was corrected.
      await outbox.enqueue(blocksOp([block(E1, '2026-11-09T10:00:00.000Z'), block(E1, at('09:50'))]))
      await outbox.enqueue(entryOp(E2, upsert({ startedAt: at('09:55') })))
      client.uploadBlocks.mockResolvedValueOnce({ accepted: 1, rejected: [{ index: 0, code: 'validation' }] })
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([{ type: 'dropped', reason: 'validation', count: 1 }])
      expect(outbox.head()).toMatchObject({ kind: 'entry', entryId: E2 }) // nothing stalls behind it
    })

    it('blocks refused company_read_only (after a status change) are dropped like validation; the rest was stored', async () => {
      // The seller suspended the company at 09:35 while this laptop was offline: the server keeps
      // the slots that ended by then and refuses the later ones for good.
      const { outbox, client, engine, events } = await setup()
      const blocks = [block(E1, at('09:10')), block(E1, at('09:20')), block(E1, at('09:30')), block(E1, at('09:40'))]
      await outbox.enqueue(blocksOp(blocks))
      await outbox.enqueue(entryOp(E1, upsert({ endedAt: at('09:50') })))
      client.uploadBlocks.mockResolvedValueOnce({
        accepted: 2,
        rejected: [
          { index: 2, code: 'company_read_only' },
          { index: 3, code: 'company_read_only' },
        ],
      })
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([{ type: 'dropped', reason: 'validation', count: 2 }])
      // not retried, and not a pause: the queued stop goes next
      expect(outbox.head()).toMatchObject({ kind: 'entry', entryId: E1 })
      expect(client.running).not.toHaveBeenCalled()
    })

    it('blocks rejected as in the future are kept and retried until the horizon', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:40')), block(E1, at('09:50'))]))
      client.uploadBlocks
        .mockResolvedValueOnce({ accepted: 1, rejected: [{ index: 1, code: 'validation' }] })
        .mockResolvedValueOnce({ accepted: 0, rejected: [{ index: 0, code: 'validation' }] })
      expect(await engine.tick()).toBe('backoff')
      expect(blocksOf(outbox.head()).map((b) => b.blockStart)).toEqual([at('09:50')])
      expect(Date.parse(outbox.head()!.nextAttemptAt)).toBe(t + 1000)
      expect(events).toEqual([])

      // 30 minutes after its start the device clock can't be "just ahead" any more: drop it.
      t = Date.parse(at('10:20'))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([{ type: 'dropped', reason: 'validation', count: 1 }])
      expect(outbox.size()).toBe(0)
    })

    it('not_found blocks wait behind their entry if it is still queued', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:40')), block(E2, at('09:50'))], 'A'))
      await outbox.enqueue(entryOp(E2, upsert({ startedAt: at('09:45') }), 'B'))
      await outbox.enqueue(blocksOp([block(E2, at('10:00'))], 'C'))
      client.uploadBlocks.mockResolvedValueOnce({ accepted: 1, rejected: [{ index: 1, code: 'not_found' }] })
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([])
      const list = outbox.list()
      expect(list.map((o) => o.kind)).toEqual(['entry', 'blocks', 'blocks'])
      expect(list[0]!.id).toBe('B')
      expect(blocksOf(list[1]).map((b) => [b.entryId, b.blockStart])).toEqual([[E2, at('09:50')]])
      expect(list[2]!.id).toBe('C')
    })

    it('a whole-request 422 drops every block as validation', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:40')), block(E1, at('09:50'))]))
      client.uploadBlocks.mockRejectedValueOnce(new QuartApiError(422, 'validation'))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([{ type: 'dropped', reason: 'validation', count: 2 }])
      expect(outbox.size()).toBe(0)
    })

    it('a lost recovery request re-sends the whole op later (safe: the last upload wins)', async () => {
      const { outbox, client, engine, events } = await setup()
      await outbox.enqueue(blocksOp([block(E1, at('09:40'))]))
      client.uploadBlocks.mockResolvedValueOnce({ accepted: 0, rejected: [{ index: 0, code: 'block_outside_entry' }] })
      client.running.mockRejectedValueOnce(new QuartApiError(502, 'unknown'))
      expect(await engine.tick()).toBe('backoff')
      expect(events).toEqual([])
      expect(blocksOf(outbox.head())).toHaveLength(1)
    })
  })

  describe('screenshots', () => {
    async function shotOp(box: Outbox) {
      const fullPath = join(dir, `${S1}.webp`)
      const thumbPath = join(dir, `${S1}-thumb.webp`)
      await writeFile(fullPath, Buffer.from('FULL-WEBP'))
      await writeFile(thumbPath, Buffer.from('THUMB'))
      await box.enqueue({
        kind: 'screenshot',
        screenshotId: S1,
        blockStart: at('09:50'),
        takenAt: '2026-11-08T09:53:21.000Z',
        blurred: true,
        fullPath,
        thumbPath,
      })
      return { fullPath, thumbPath }
    }

    it('screenshot op uploads both files, registers, deletes local files', async () => {
      const { outbox, client, engine, events } = await setup()
      await shotOp(outbox)
      expect(await engine.tick()).toBe('progress')
      expect(client.requestScreenshotUpload).toHaveBeenCalledWith({
        screenshotId: S1,
        blockStart: at('09:50'),
        takenAt: '2026-11-08T09:53:21.000Z',
        bytes: 9,
        thumbBytes: 5,
        // The server checks blurring before it hands out links (api.ts).
        blurred: true,
      })
      expect(client.putObject.mock.calls.map(([url, headers, body]) => [url, headers, Buffer.from(body).toString()])).toEqual([
        ['https://store.test/full', { 'content-type': 'image/webp' }, 'FULL-WEBP'],
        ['https://store.test/thumb', { 'content-type': 'image/webp' }, 'THUMB'],
      ])
      expect(client.registerScreenshot).toHaveBeenCalledWith({
        screenshotId: S1,
        blockStart: at('09:50'),
        takenAt: '2026-11-08T09:53:21.000Z',
        blurred: true,
      })
      expect(await readdir(dir)).toEqual(['outbox.json'])
      expect(outbox.size()).toBe(0)
      expect(events).toEqual([])
    })

    it('screenshot_registered skips the uploads and registers again', async () => {
      const { outbox, client, engine } = await setup()
      await shotOp(outbox)
      client.requestScreenshotUpload.mockRejectedValueOnce(new QuartApiError(409, 'screenshot_registered'))
      expect(await engine.tick()).toBe('progress')
      expect(client.putObject).not.toHaveBeenCalled()
      expect(client.registerScreenshot).toHaveBeenCalledTimes(1)
      expect(await readdir(dir)).toEqual(['outbox.json'])
      expect(outbox.size()).toBe(0)
    })

    for (const [status, code] of [
      [409, 'screenshot_limit'],
      [403, 'screenshots_disabled'],
    ] as const) {
      it(`${code} drops the files and reports it`, async () => {
        const { outbox, client, engine, events } = await setup()
        await shotOp(outbox)
        client.requestScreenshotUpload.mockRejectedValueOnce(new QuartApiError(status, code))
        expect(await engine.tick()).toBe('progress')
        expect(events).toEqual([{ type: 'dropped', reason: code, count: 1 }])
        expect(await readdir(dir)).toEqual(['outbox.json'])
        expect(outbox.size()).toBe(0)
      })
    }

    it('files already gone (deleted before a crash lost the ack) are registered again', async () => {
      const { outbox, client, engine, events } = await setup()
      const { fullPath, thumbPath } = await shotOp(outbox)
      await rm(fullPath)
      await rm(thumbPath)
      expect(await engine.tick()).toBe('progress')
      expect(client.requestScreenshotUpload).not.toHaveBeenCalled()
      expect(client.registerScreenshot).toHaveBeenCalledTimes(1)
      expect(events).toEqual([])
      expect(outbox.size()).toBe(0)
    })

    it('files gone and never uploaded: register refuses, the op is dropped', async () => {
      const { outbox, client, engine, events } = await setup()
      const { fullPath } = await shotOp(outbox)
      await rm(fullPath)
      client.registerScreenshot.mockRejectedValueOnce(new QuartApiError(422, 'validation'))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([{ type: 'dropped', reason: 'validation', count: 1 }])
      expect(await readdir(dir)).toEqual(['outbox.json']) // the orphan thumbnail goes too
    })

    it('a storage PUT failure: 5xx backs off, other 4xx drop, never read as our own 401/403', async () => {
      const { outbox, client, engine, events } = await setup()
      await shotOp(outbox)
      client.putObject.mockRejectedValueOnce(new QuartApiError(503, 'upload_failed'))
      expect(await engine.tick()).toBe('backoff')
      expect((await readdir(dir)).length).toBe(3)
      t = Date.parse(outbox.head()!.nextAttemptAt)
      // The storage's 401 is about the signed link, not our session: no sign-out, no pause.
      client.putObject.mockRejectedValueOnce(new QuartApiError(401, 'upload_failed'))
      expect(await engine.tick()).toBe('progress')
      expect(events).toEqual([{ type: 'dropped', reason: 'validation', count: 1 }])
      expect(await readdir(dir)).toEqual(['outbox.json'])
      expect(client.registerScreenshot).not.toHaveBeenCalled()
    })

    it('a non-JSON answer to register keeps the files and retries', async () => {
      const { outbox, client, engine } = await setup()
      await shotOp(outbox)
      client.registerScreenshot.mockResolvedValueOnce(null as never)
      expect(await engine.tick()).toBe('backoff')
      expect((await readdir(dir)).length).toBe(3)
      expect(outbox.size()).toBe(1)
    })

    it('company_read_only keeps the files for later', async () => {
      const { outbox, client, engine, events } = await setup()
      await shotOp(outbox)
      client.registerScreenshot.mockRejectedValueOnce(new QuartApiError(403, 'company_read_only'))
      expect(await engine.tick()).toBe('paused')
      expect(events).toEqual([{ type: 'company_read_only' }])
      expect((await readdir(dir)).length).toBe(3)
      expect(outbox.size()).toBe(1)
    })
  })

  it('401 pauses sync and signals signed-out; 403 company_read_only stops tracking', async () => {
    const { outbox, client, engine, events } = await setup()
    await outbox.enqueue(entryOp(E1))
    client.upsertEntry.mockRejectedValueOnce(new QuartApiError(401, 'unauthorized'))
    expect(await engine.tick()).toBe('paused')
    expect(events).toEqual([{ type: 'signed_out' }])
    expect(outbox.head()).toMatchObject({ entryId: E1, attempts: 0 })

    // Paused: nothing is sent, however long we wait, until resume().
    t += 60 * MIN
    expect(await engine.tick()).toBe('paused')
    expect(client.upsertEntry).toHaveBeenCalledTimes(1)

    engine.resume()
    client.upsertEntry.mockRejectedValueOnce(new QuartApiError(403, 'company_read_only'))
    expect(await engine.tick()).toBe('paused')
    expect(events).toEqual([{ type: 'signed_out' }, { type: 'company_read_only' }])
    expect(await engine.tick()).toBe('paused')
    expect(client.upsertEntry).toHaveBeenCalledTimes(2)

    engine.resume()
    expect(await engine.tick()).toBe('progress')
    expect(outbox.size()).toBe(0)
    expect(await engine.tick()).toBe('idle')
  })

  it('read-only: stops of entries the server holds still go out, everything else waits', async () => {
    const { outbox, client, engine, events } = await setup()
    await outbox.enqueue(entryOp(E1, upsert({ startedAt: at('09:00') }), 'start-E1'))
    expect(await engine.tick()).toBe('progress') // the server now holds E1

    await outbox.enqueue(blocksOp([block(E1, at('09:50'))], 'blocks'))
    await outbox.enqueue(entryOp(E3, upsert({ startedAt: at('09:30'), endedAt: at('09:40') }), 'never-held'))
    await outbox.enqueue(entryOp(E1, upsert({ startedAt: at('09:00'), endedAt: at('10:00') }), 'stop-E1'))
    client.uploadBlocks.mockRejectedValueOnce(new QuartApiError(403, 'company_read_only'))
    expect(await engine.tick()).toBe('paused')
    expect(events).toEqual([{ type: 'company_read_only' }])

    // The server allows a stop while read-only; holding it back would let the server timer run.
    expect(await engine.tick()).toBe('progress')
    expect(client.upsertEntry).toHaveBeenLastCalledWith(E1, upsert({ startedAt: at('09:00'), endedAt: at('10:00') }))
    expect(ids(outbox)).toEqual(['blocks', 'never-held'])
    expect(await engine.tick()).toBe('paused')
    expect(client.uploadBlocks).toHaveBeenCalledTimes(1)
    expect(client.upsertEntry).toHaveBeenCalledTimes(2)

    engine.resume()
    expect(await engine.tick()).toBe('progress')
    expect(ids(outbox)).toEqual(['never-held'])
  })

  it('read-only: a stop the server still refuses backs off instead of looping or re-notifying', async () => {
    const { outbox, client, engine, events } = await setup()
    await outbox.enqueue(entryOp(E1, upsert({ startedAt: at('09:00') })))
    expect(await engine.tick()).toBe('progress')
    await outbox.enqueue(blocksOp([block(E1, at('09:50'))]))
    await outbox.enqueue(entryOp(E1, upsert({ startedAt: at('09:00'), endedAt: at('10:00') }), 'stop'))
    client.uploadBlocks.mockRejectedValueOnce(new QuartApiError(403, 'company_read_only'))
    expect(await engine.tick()).toBe('paused')
    client.upsertEntry.mockRejectedValueOnce(new QuartApiError(403, 'company_read_only'))
    expect(await engine.tick()).toBe('paused')
    expect(events).toEqual([{ type: 'company_read_only' }]) // once
    expect(outbox.list().find((o) => o.id === 'stop')).toMatchObject({ attempts: 1 })
    expect(await engine.tick()).toBe('backoff') // the stop waits for its retry
    expect(client.upsertEntry).toHaveBeenCalledTimes(2)
  })

  it('signed out: not even stops go out', async () => {
    const { outbox, client, engine } = await setup()
    await outbox.enqueue(entryOp(E1, upsert({ startedAt: at('09:00') })))
    expect(await engine.tick()).toBe('progress')
    await outbox.enqueue(blocksOp([block(E1, at('09:50'))]))
    await outbox.enqueue(entryOp(E1, upsert({ startedAt: at('09:00'), endedAt: at('10:00') })))
    client.uploadBlocks.mockRejectedValueOnce(new QuartApiError(401, 'unauthorized'))
    expect(await engine.tick()).toBe('paused')
    expect(await engine.tick()).toBe('paused')
    expect(client.upsertEntry).toHaveBeenCalledTimes(1)
  })
})
