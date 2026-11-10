import { BLOCK_SECONDS, type BlockUpload, type EntryDto } from '@quart/shared'
import type { QuartClient } from '../api/client'
import { QuartApiError, QuartNetworkError, QuartValidationError } from '../api/errors'
import type { Clock } from '../util/clock'
import type { NewOutboxOp, Outbox, OutboxOp } from './outbox'

/** The client calls the engine makes; a `QuartClient` fits. */
export type SyncClient = Pick<
  QuartClient,
  'upsertEntry' | 'getEntry' | 'running' | 'uploadBlocks' | 'requestScreenshotUpload' | 'putObject' | 'registerScreenshot'
>

export type DropReason =
  | 'entry_closed'
  | 'overlap'
  | 'backfill_window'
  | 'block_outside_entry'
  | 'validation'
  /** A block whose entry the server doesn't know and that no queued op will create. */
  | 'not_found'
  | 'screenshot_limit'
  | 'screenshots_disabled'

/**
 * What the engine tells the app.
 * - `signed_out`, `company_read_only`: sync is paused until `resume()`; the op stays queued.
 *   While read-only, stops of entries the server holds still go out (see SyncEngine).
 * - `dropped`: queued items the server refused for good (or, for `backfill_window`, that it
 *   would refuse), counted per reason.
 * - `entry_reconciled`: an entry change was refused (409 `entry_closed`, 422 `validation`) or
 *   ignored (a closed entry answering a running upsert); this is the entry as the server stores it.
 * - `running_adopted`: the server's running entry (`GET /entries/running`; null when no timer
 *   runs), fetched because `staleEntryId` turned out closed or trimmed on the server: after an
 *   entry recovery above, or before dropping or re-pointing `block_outside_entry` blocks.
 *   `staleEntry` is that entry as the server stores it now (null when it has none), so the timer
 *   can tell this device's own split tail (`isSplitTail`) from another machine's timer. The
 *   timer adopts `entry` only if the entry it runs locally is `staleEntryId`: a timer that has
 *   moved on to an entry still queued must keep it.
 */
export type SyncEvent =
  | { type: 'signed_out' }
  | { type: 'company_read_only' }
  | { type: 'dropped'; reason: DropReason; count: number }
  | { type: 'entry_reconciled'; entry: EntryDto }
  | { type: 'running_adopted'; staleEntryId: string; entry: EntryDto | null; staleEntry: EntryDto | null }

export interface SyncEngineDeps {
  outbox: Outbox
  client: SyncClient
  clock: Clock
  onEvent: (e: SyncEvent) => void
  readFile: (p: string) => Promise<Uint8Array>
  removeFile: (p: string) => Promise<void>
}

/**
 * - `idle`: nothing queued.
 * - `progress`: an op was settled (sent, dropped or rewritten); call again for the next.
 * - `backoff`: the op to send next waits for its next attempt.
 * - `paused`: signed out, or company read-only with no stop left to send; the rest waits for
 *   `resume()`.
 */
export type TickResult = 'idle' | 'progress' | 'backoff' | 'paused'

const BACKOFF_FIRST_MS = 1_000
const BACKOFF_CAP_MS = 300_000
/** New entries start at most 7 days back (server `MAX_BACKDATE_MS`). */
const BACKFILL_MS = 7 * 24 * 3_600_000
const BLOCK_MS = BLOCK_SECONDS * 1000
/**
 * A block refused as starting in the future (the device clock is ahead) is retried while its
 * start is within this much of the device's clock, either side; otherwise it is dropped: a
 * clock further off breaks its entries as well.
 */
const FUTURE_BLOCK_RETRY_MS = 30 * 60_000

/** 1 s, 2 s, 4 s … capped at 300 s, by the failed attempts so far. */
export const backoffMs = (attempts: number) => Math.min(BACKOFF_CAP_MS, BACKOFF_FIRST_MS * 2 ** attempts)

/**
 * Sends the outbox to the server in order, one op per `tick()`, and applies every answer of
 * the device-API contract (`packages/shared/src/api.ts`). Only the head op is ever sent, once
 * its `nextAttemptAt` has come, so nothing overtakes a change that is waiting to retry. Each
 * outcome is written to the outbox in one atomic change before any event is emitted.
 *
 * Pauses: signed out (401) sends nothing until `resume()`. Company read-only sends only stops
 * (an entry op with `endedAt` for an entry the server holds), first queued first, because the
 * server still allows them and holding one back would leave the server timer running; every
 * other op waits for `resume()`.
 */
export class SyncEngine {
  private pausedFor: 'signed_out' | 'company_read_only' | null = null
  private woken = false
  private inFlight: Promise<TickResult> | null = null
  /** Moves on at each `resume()`: a pause answered to a request sent before it is stale. */
  private generation = 0

  constructor(private readonly deps: SyncEngineDeps) {}

  /**
   * Settles at most one op. Concurrent calls share the run in flight, so an op is never sent
   * twice at once. Rejects only if the outbox can't be written or `onEvent` throws.
   */
  tick(): Promise<TickResult> {
    this.inFlight ??= this.run().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  /**
   * Restarts a paused engine (after a new sign-in, or when the company can write again). A 401
   * or read-only answer to a request sent before this call belongs to the previous session: it
   * never pauses the engine again; its op is simply retried.
   */
  resume(): void {
    this.pausedFor = null
    this.generation++
  }

  /**
   * The network is back or the machine resumed: the next `tick()` sends its op at once, ignoring
   * that op's `nextAttemptAt` (its attempt count, and so the next backoff, stays). A pause stays.
   */
  wake(): void {
    this.woken = true
  }

  private async run(): Promise<TickResult> {
    if (this.pausedFor === 'signed_out') return 'paused'
    const op = this.nextOp()
    if (!op) return this.pausedFor ? 'paused' : 'idle'
    const now = this.deps.clock.now()
    const woken = this.woken
    this.woken = false
    const wait = Date.parse(op.nextAttemptAt) - now.getTime()
    // Every wait is set at most BACKOFF_CAP_MS ahead; a longer one means the clock went back.
    if (!woken && wait > 0 && wait <= BACKOFF_CAP_MS) return 'backoff'

    const events: SyncEvent[] = []
    const generation = this.generation
    let result: TickResult
    try {
      result = await this.process(op, now, events)
    } catch (e) {
      events.length = 0 // nothing of a failed run was committed
      if (generation !== this.generation && isPause(e)) return 'backoff'
      result = await this.fail(op, e, now, events)
    }
    this.emit(events)
    return result
  }

  /** The head op; while read-only, the first queued stop of an entry the server holds. */
  private nextOp(): OutboxOp | undefined {
    const { outbox } = this.deps
    if (this.pausedFor !== 'company_read_only') return outbox.head()
    return outbox
      .list()
      .find((o) => o.kind === 'entry' && o.body.endedAt !== null && outbox.isEntryAccepted(o.entryId))
  }

  private process(op: OutboxOp, now: Date, events: SyncEvent[]): Promise<TickResult> {
    switch (op.kind) {
      case 'entry':
        return this.sendEntry(op, now, events)
      case 'blocks':
        return this.sendBlocks(op, now, events)
      case 'screenshot':
        return this.sendScreenshot(op, events)
    }
  }

  /** Answers every op kind shares; op-specific ones are handled before they get here. */
  private async fail(op: OutboxOp, e: unknown, now: Date, events: SyncEvent[]): Promise<TickResult> {
    if (e instanceof QuartApiError) {
      if (e.status === 401) {
        this.pausedFor = 'signed_out'
        events.push({ type: 'signed_out' })
        return 'paused'
      }
      if (e.status === 403 && e.code === 'company_read_only') {
        if (this.pausedFor === 'company_read_only') {
          // A stop sent while read-only and still refused: retry it later, no second notice.
          await this.backoff(op, now)
          return 'paused'
        }
        this.pausedFor = 'company_read_only'
        events.push({ type: 'company_read_only' })
        return 'paused'
      }
      if (transient(e.status)) return this.backoff(op, now)
      // No `{ error }` code: a CDN, WAF, proxy or edge page answered, not our API. Not a verdict
      // on the op, and dropping it could empty the whole queue in seconds.
      if (e.code === 'unknown') return this.backoff(op, now)
      // Any other 4xx is final: retrying it would loop forever.
      await this.drop(op, dropReasonFor(e.code), events)
      return 'progress'
    }
    // Refused by the client's own schema: nothing was sent and it would never pass.
    if (e instanceof QuartValidationError) {
      await this.drop(op, 'validation', events)
      return 'progress'
    }
    // Offline, timeout, an unexpected answer, a file that can't be read right now.
    return this.backoff(op, now)
  }

  private async backoff(op: OutboxOp, now: Date): Promise<TickResult> {
    await this.deps.outbox.reschedule(op.id, new Date(now.getTime() + backoffMs(op.attempts)))
    return 'backoff'
  }

  private async drop(op: OutboxOp, reason: DropReason, events: SyncEvent[]): Promise<void> {
    if (op.kind === 'screenshot') await this.removeShotFiles(op)
    await this.deps.outbox.ack(op.id)
    const count = op.kind === 'blocks' ? op.blocks.length : 1
    if (count > 0) events.push({ type: 'dropped', reason, count })
  }

  /* ---------- entries ---------- */

  private async sendEntry(
    op: Extract<OutboxOp, { kind: 'entry' }>,
    now: Date,
    events: SyncEvent[],
  ): Promise<TickResult> {
    const { client, outbox } = this.deps
    // The server refuses NEW entries starting more than 7 days back: don't send them. An entry
    // it already holds is always sent (a stop after a long sleep): the server clamps it at 24 h.
    if (!outbox.isEntryAccepted(op.entryId) && Date.parse(op.body.startedAt) < now.getTime() - BACKFILL_MS) {
      await this.drop(op, 'backfill_window', events)
      return 'progress'
    }

    let stored: EntryDto | null
    let reason: DropReason
    try {
      const saved = answered(await client.upsertEntry(op.entryId, op.body))
      if (op.body.endedAt !== null || saved.endedAt === null) {
        await outbox.ack(op.id, { acceptedEntryIds: [op.entryId] })
        return 'progress'
      }
      if (typeof saved.endedAt !== 'string') throw new QuartNetworkError('Unexpected answer from the server')
      // A running upsert answered with a closed entry: it was closed elsewhere.
      stored = saved
      reason = 'entry_closed'
    } catch (e) {
      // A deletion may have closed or trimmed it (api.ts, ScreenshotDeleteResponse).
      if (e instanceof QuartApiError && e.status === 409 && e.code === 'entry_closed') reason = 'entry_closed'
      else if (e instanceof QuartApiError && e.status === 422 && e.code === 'validation') reason = 'validation'
      else throw e
      stored = await this.storedEntry(op.entryId)
    }
    const running = await this.serverRunning()
    await outbox.ack(op.id, { acceptedEntryIds: heldIds(stored, running) })
    events.push({ type: 'dropped', reason, count: 1 })
    if (stored) events.push({ type: 'entry_reconciled', entry: stored })
    events.push({ type: 'running_adopted', staleEntryId: op.entryId, entry: running, staleEntry: stored })
    return 'progress'
  }

  private async storedEntry(id: string): Promise<EntryDto | null> {
    try {
      return answered(await this.deps.client.getEntry(id))
    } catch (e) {
      if (e instanceof QuartApiError && e.status === 404 && e.code === 'not_found') return null
      throw e
    }
  }

  private async serverRunning(): Promise<EntryDto | null> {
    const res = answered(await this.deps.client.running())
    if (res.entry === undefined) throw new QuartNetworkError('Unexpected answer from the server')
    return res.entry
  }

  /* ---------- activity blocks ---------- */

  /**
   * The op is settled once the answer arrives; each rejected block is handled per api.ts:
   * - `block_outside_entry`: fetch the running entry and the old entry as stored. If the running
   *   entry is the old entry's own split tail (`isSplitTail`: a screenshot deletion cut it),
   *   blocks it meets are re-sent under its id, first in the queue and in order, and so are the
   *   later queued blocks of the same old entry that it meets. Any other running entry (another
   *   machine's, the extension's) never takes them: the last upload of a slot wins, so it would
   *   overwrite that device's own activity. The others are dropped, and so is every later
   *   queued block of the old entry that starts at or after its stored end.
   * - `not_found`: if an op creating the entry is still queued, the block moves right behind
   *   it; otherwise it is dropped.
   * - `validation` (starts in the future: the device clock is ahead): retried with backoff while
   *   its start is less than FUTURE_BLOCK_RETRY_MS from now, either side; otherwise dropped.
   * - `company_read_only` (the company became read-only or suspended before the block's slot
   *   ended; the slots before were stored): dropped, counted as `validation`, like any other
   *   code. The server never takes that time, so retrying would only loop.
   * If a recovery request fails, the whole op is retried later: re-sending blocks is safe.
   */
  private async sendBlocks(
    op: Extract<OutboxOp, { kind: 'blocks' }>,
    now: Date,
    events: SyncEvent[],
  ): Promise<TickResult> {
    const nowMs = now.getTime()
    const res = answered(await this.deps.client.uploadBlocks(op.blocks))
    if (!Array.isArray(res.rejected)) throw new QuartNetworkError('Unexpected answer from the server')
    const codeAt = new Map<number, string>()
    for (const r of res.rejected) if (op.blocks[r.index]) codeAt.set(r.index, r.code)

    const dropped = new Map<DropReason, number>()
    const count = (reason: DropReason, n = 1) => dropped.set(reason, (dropped.get(reason) ?? 0) + n)

    const outsideIds = new Map<string, string>() // lower-case id → id as sent
    for (const [i, code] of codeAt) {
      if (code === 'block_outside_entry') {
        const id = op.blocks[i]!.entryId
        if (!outsideIds.has(lower(id))) outsideIds.set(lower(id), id)
      }
    }
    const running = outsideIds.size > 0 ? await this.serverRunning() : null
    // Each old entry as stored: where it ends, and whether the running entry is its own tail.
    const staleStored = new Map<string, EntryDto | null>()
    for (const [id, sent] of outsideIds) staleStored.set(id, await this.storedEntry(sent))
    const repoint = (b: BlockUpload): BlockUpload | null => {
      const stale = staleStored.get(lower(b.entryId))
      return running && stale && isSplitTail(running, stale) && meets(b, running, nowMs)
        ? { ...b, entryId: running.id }
        : null
    }

    const resend: BlockUpload[] = [] // stays at the head, in the op's order
    let retryLater = false
    const waiting = new Map<string, BlockUpload[]>() // not_found, by lower-case entry id
    const lostEntries = new Set<string>() // old entries whose rejected blocks were dropped
    op.blocks.forEach((b, i) => {
      const code = codeAt.get(i)
      if (code === undefined) return // stored
      if (code === 'block_outside_entry') {
        const moved = repoint(b)
        if (moved) resend.push(moved)
        else {
          count('block_outside_entry')
          lostEntries.add(lower(b.entryId))
        }
      } else if (code === 'validation') {
        // Bounded on both sides: a start far ahead of the device's own clock (flushed while the
        // clock was wrong) would otherwise stall all sync for as long as the clock was off.
        const age = nowMs - Date.parse(b.blockStart)
        if (age > -FUTURE_BLOCK_RETRY_MS && age < FUTURE_BLOCK_RETRY_MS) {
          resend.push(b)
          retryLater = true
        } else count('validation')
      } else if (code === 'not_found') {
        const list = waiting.get(lower(b.entryId)) ?? []
        list.push(b)
        waiting.set(lower(b.entryId), list)
      } else count('validation') // company_read_only, and any code this build doesn't know
    })

    // Where the server closed each old entry, so later queued blocks past it can go now.
    const storedEnd = new Map<string, number>()
    for (const id of lostEntries) {
      const stored = staleStored.get(id)
      if (stored?.endedAt) storedEnd.set(id, Date.parse(stored.endedAt))
    }
    const fixLater = (b: BlockUpload): BlockUpload | null => {
      const id = lower(b.entryId)
      if (!outsideIds.has(id)) return b
      const moved = repoint(b)
      if (moved) return moved
      const end = storedEnd.get(id)
      if (end !== undefined && Date.parse(b.blockStart) >= end) {
        count('block_outside_entry')
        return null
      }
      return b
    }

    await this.deps.outbox.edit((ops) => {
      const out: NewOutboxOp[] = []
      const placed = new Set<string>()
      for (const o of ops) {
        if (o.id === op.id) {
          if (resend.length > 0) {
            out.push(
              retryLater
                ? {
                    id: op.id,
                    kind: 'blocks',
                    blocks: resend,
                    attempts: op.attempts + 1,
                    nextAttemptAt: new Date(nowMs + backoffMs(op.attempts)).toISOString(),
                  }
                : { id: op.id, kind: 'blocks', blocks: resend },
            )
          }
          continue
        }
        if (o.kind === 'blocks' && outsideIds.size > 0) {
          const blocks = o.blocks.map(fixLater).filter((b): b is BlockUpload => b !== null)
          if (blocks.length > 0) out.push({ ...o, blocks })
        } else out.push(o)
        const id = o.kind === 'entry' ? lower(o.entryId) : null
        if (id !== null && waiting.has(id) && !placed.has(id)) {
          out.push({ kind: 'blocks', blocks: waiting.get(id)! })
          placed.add(id)
        }
      }
      for (const [id, blocks] of waiting) if (!placed.has(id)) count('not_found', blocks.length)
      return out
    }, { acceptedEntryIds: heldIds(running) })

    for (const [reason, n] of dropped) events.push({ type: 'dropped', reason, count: n })
    for (const [id, staleEntryId] of outsideIds) {
      events.push({ type: 'running_adopted', staleEntryId, entry: running, staleEntry: staleStored.get(id) ?? null })
    }
    return retryLater ? 'backoff' : 'progress'
  }

  /* ---------- screenshots ---------- */

  /**
   * Upload link → PUT full → PUT thumbnail → register → delete the local files → ack. An id the
   * server already stores (409 `screenshot_registered`), or local files already gone (deleted
   * before a crash lost the ack), go straight to register, which is idempotent.
   */
  private async sendScreenshot(
    op: Extract<OutboxOp, { kind: 'screenshot' }>,
    events: SyncEvent[],
  ): Promise<TickResult> {
    const { client, outbox } = this.deps
    const { screenshotId, blockStart, takenAt, blurred } = op
    const files = await this.readShot(op)
    if (files) {
      let links: Awaited<ReturnType<SyncClient['requestScreenshotUpload']>> | null
      try {
        links = answered(
          await client.requestScreenshotUpload({
            screenshotId,
            blockStart,
            takenAt,
            bytes: files.full.byteLength,
            thumbBytes: files.thumb.byteLength,
            blurred,
          }),
        )
      } catch (e) {
        if (!(e instanceof QuartApiError && e.status === 409 && e.code === 'screenshot_registered')) throw e
        links = null
      }
      if (links) {
        try {
          await client.putObject(links.upload.url, links.upload.headers, files.full)
          await client.putObject(links.thumbUpload.url, links.thumbUpload.headers, files.thumb)
        } catch (e) {
          // The storage's own refusal: never our session or company status, and final.
          if (!(e instanceof QuartApiError) || transient(e.status)) throw e
          await this.drop(op, 'validation', events)
          return 'progress'
        }
      }
    }
    answered(await client.registerScreenshot({ screenshotId, blockStart, takenAt, blurred }))
    await this.removeShotFiles(op)
    await outbox.ack(op.id)
    return 'progress'
  }

  /** Both files, or null when one is gone. Any other read error is retried later. */
  private async readShot(
    op: Extract<OutboxOp, { kind: 'screenshot' }>,
  ): Promise<{ full: Uint8Array; thumb: Uint8Array } | null> {
    try {
      return { full: await this.deps.readFile(op.fullPath), thumb: await this.deps.readFile(op.thumbPath) }
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return null
      throw e
    }
  }

  /** Best effort: a file that can't be removed now is only a leftover, the server has its copy. */
  private async removeShotFiles(op: Extract<OutboxOp, { kind: 'screenshot' }>): Promise<void> {
    await Promise.all([op.fullPath, op.thumbPath].map((p) => this.deps.removeFile(p).catch(() => undefined)))
  }

  private emit(events: SyncEvent[]): void {
    let failure: { error: unknown } | null = null
    for (const e of events) {
      try {
        this.deps.onEvent(e)
      } catch (error) {
        failure ??= { error }
      }
    }
    if (failure) throw failure.error
  }
}

/** An answer that pauses the engine: signed out, or the company can't write. */
const isPause = (e: unknown) =>
  e instanceof QuartApiError && (e.status === 401 || (e.status === 403 && e.code === 'company_read_only'))

/** Worth retrying later: the server or the path to it is having trouble. */
const transient = (status: number) => status >= 500 || status === 408 || status === 429 || status < 400

function dropReasonFor(code: string): DropReason {
  return code === 'overlap' || code === 'screenshot_limit' || code === 'screenshots_disabled' ? code : 'validation'
}

/** A 2xx that isn't JSON (a captive portal, a proxy page) is no answer: retry, never assume success. */
function answered<T>(value: T): NonNullable<T> {
  if (value === null || typeof value !== 'object') throw new QuartNetworkError('Unexpected answer from the server')
  return value as NonNullable<T>
}

const lower = (id: string) => id.toLowerCase()

/** Ids of the entries the server just returned as stored. */
const heldIds = (...entries: Array<EntryDto | null>) => entries.flatMap((e) => (e ? [e.id] : []))

/**
 * `tail` is the split tail of `stale`, as cutting 10-minute slots out of a running entry leaves
 * it (api.ts, ScreenshotDeleteResponse): `stale` ends at the start of the first cut slot and
 * `tail`, another id, runs from the end of the last one, a whole number of slots later (one for
 * a single deletion; more after several deletions, or an admin's cut on the web), on the grid,
 * with the same project, task and source. Another machine's timer never matches: starting one
 * closes the running entry at its own start (no gap at all), and its blocks are that machine's.
 */
export function isSplitTail(tail: EntryDto, stale: EntryDto): boolean {
  if (tail.endedAt !== null || stale.endedAt === null || lower(tail.id) === lower(stale.id)) return false
  const start = Date.parse(tail.startedAt)
  const gap = start - Date.parse(stale.endedAt)
  return (
    start % BLOCK_MS === 0 &&
    gap >= BLOCK_MS &&
    gap % BLOCK_MS === 0 &&
    lower(tail.projectId) === lower(stale.projectId) &&
    lower(tail.taskId ?? '') === lower(stale.taskId ?? '') &&
    tail.source === stale.source
  )
}

/** The server's rule: the block starts before the entry's end (now, while it runs) and ends after its start. */
function meets(b: BlockUpload, entry: EntryDto, nowMs: number): boolean {
  const start = Date.parse(b.blockStart)
  const end = entry.endedAt === null ? nowMs : Date.parse(entry.endedAt)
  return start < end && start + BLOCK_MS > Date.parse(entry.startedAt)
}

function errorCode(e: unknown): string | undefined {
  return e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : undefined
}
