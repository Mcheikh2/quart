import { randomUUID } from 'node:crypto'
import * as nodeFs from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import type { BlockUpload, EntryUpsert } from '@quart/shared'

/** The file operations the outbox uses; injectable for tests. */
export type OutboxFs = Pick<typeof nodeFs, 'mkdir' | 'readFile' | 'rename' | 'rm' | 'writeFile'>

type OpPayload =
  | { kind: 'entry'; entryId: string; body: EntryUpsert }
  | { kind: 'blocks'; blocks: BlockUpload[] }
  | {
      kind: 'screenshot'
      screenshotId: string
      blockStart: string
      takenAt: string
      blurred: boolean
      /** The encoded WebP files waiting in `userData/pending-shots/`. */
      fullPath: string
      thumbPath: string
    }

interface OpMeta {
  id: string
  /** Failed attempts so far; sets the backoff. */
  attempts: number
  /** ISO instant before which the op isn't sent. */
  nextAttemptAt: string
}

/** One queued change, as stored. */
export type OutboxOp = OpPayload & OpMeta

/** What `enqueue` and `edit` take: the id defaults to a new UUID, attempts to 0, the op is due at once. */
export type NewOutboxOp = OpPayload & Partial<OpMeta>

export interface OutboxOptions {
  fs?: OutboxFs
  /** Names the backup of a corrupt file; defaults to the system clock. */
  now?: () => Date
}

/** Records entry ids the server holds alongside an `ack` or `edit`, in the same write. */
export interface AcceptOptions {
  acceptedEntryIds?: readonly string[]
}

const VERSION = 1
const DUE_NOW = new Date(0).toISOString()
/**
 * How many accepted entry ids are remembered (most recent first kept). The device's running
 * entry is always among its latest ones: each new entry closes the running one.
 */
export const MAX_ACCEPTED_ENTRIES = 500

interface OutboxState {
  ops: readonly OutboxOp[]
  /** Lower-case ids of entries the server has accepted, oldest first. */
  accepted: readonly string[]
}

/**
 * The durable local queue of everything the server hasn't confirmed yet: entry changes,
 * activity blocks and screenshots. FIFO. Each change is written to disk before its promise
 * resolves, atomically: a tmp file in the same folder, flushed to the disk (fsync), then
 * renamed over the outbox. The previous file is never written in place, so a crash or power cut
 * leaves either the previous or the next queue, never half of one. Changes are applied one at
 * a time in call order; `head()`, `list()` and `size()` show the last written state.
 *
 * It also remembers which entries the server has accepted (`isEntryAccepted`), so the sync
 * engine never applies the new-entry backfill window to a stop or update of one of them.
 */
export class Outbox {
  private state: OutboxState
  private acceptedSet: ReadonlySet<string>
  private pending: Promise<void> = Promise.resolve()
  private closed = false

  private constructor(
    private readonly file: string,
    private readonly fs: OutboxFs,
    state: OutboxState,
    /**
     * Set when the file on disk couldn't be read as an outbox: it was moved to this path (never
     * deleted) and this outbox started empty. The caller decides how to surface it.
     */
    readonly corruptBackup: string | null,
  ) {
    this.state = state
    this.acceptedSet = new Set(state.accepted)
  }

  private get ops(): readonly OutboxOp[] {
    return this.state.ops
  }

  /**
   * Loads the queue. A missing file is an empty queue; a leftover tmp file (a crash mid-write)
   * is removed. A file that isn't valid JSON or isn't an outbox is moved aside as
   * `<name>.corrupt-<timestamp>.json` and a fresh, empty queue starts. Any other read error
   * (locked, no access) rejects, and the file is left alone.
   */
  static async open(file: string, opts: OutboxOptions = {}): Promise<Outbox> {
    const fs = opts.fs ?? nodeFs
    await fs.rm(tmpPath(file), { force: true }).catch(() => undefined)
    let text: string
    try {
      text = await fs.readFile(file, 'utf8')
    } catch (e) {
      if (errorCode(e) === 'ENOENT') return new Outbox(file, fs, EMPTY, null)
      throw e
    }
    const state = parseOutbox(text)
    if (state) return new Outbox(file, fs, state, null)
    const backup = corruptPath(file, (opts.now ?? (() => new Date()))())
    await renameWithRetry(fs, file, backup)
    return new Outbox(file, fs, EMPTY, backup)
  }

  /** Appends an op. Rejects a malformed op or a duplicate id, so the file always loads again. */
  enqueue(op: NewOutboxOp): Promise<void> {
    return this.commit((ops) => {
      const next = normalize(op)
      if (ops.some((o) => o.id === next.id)) throw new Error(`Outbox: duplicate op id ${next.id}`)
      return [...ops, next]
    })
  }

  head(): OutboxOp | undefined {
    return this.ops[0]
  }

  /** Every queued op, oldest first. Ops are frozen: change them with `edit`. */
  list(): readonly OutboxOp[] {
    return this.ops
  }

  size(): number {
    return this.ops.length
  }

  /**
   * Removes the op (an unknown id is a no-op) and records `acceptedEntryIds`, the entries the
   * server answered as stored, in the same write.
   */
  ack(id: string, opts: AcceptOptions = {}): Promise<void> {
    return this.commit(
      (ops) => (ops.some((o) => o.id === id) ? ops.filter((o) => o.id !== id) : null),
      opts.acceptedEntryIds,
    )
  }

  /** The server has accepted this entry (case-insensitive), as recorded by `ack` or `edit`. */
  isEntryAccepted(entryId: string): boolean {
    return this.acceptedSet.has(entryId.toLowerCase())
  }

  /** Every entry id recorded as accepted (lower-case, oldest first). */
  acceptedEntryIds(): readonly string[] {
    return this.state.accepted
  }

  /** Counts one more failed attempt and holds the op until `nextAttemptAt`. */
  reschedule(id: string, nextAttemptAt: Date): Promise<void> {
    const at = nextAttemptAt.toISOString()
    return this.commit((ops) =>
      ops.some((o) => o.id === id)
        ? ops.map((o) => (o.id === id ? { ...o, attempts: o.attempts + 1, nextAttemptAt: at } : o))
        : null,
    )
  }

  /**
   * Rewrites the whole queue in one atomic write (the sync engine's multi-op recoveries), with
   * `acceptedEntryIds` recorded in the same write.
   */
  edit(fn: (ops: readonly OutboxOp[]) => readonly NewOutboxOp[], opts: AcceptOptions = {}): Promise<void> {
    return this.commit((ops) => {
      const next = fn(ops).map(normalize)
      if (new Set(next.map((o) => o.id)).size !== next.length) throw new Error('Outbox: duplicate op id')
      return next
    }, opts.acceptedEntryIds)
  }

  /**
   * Lets the changes already asked for finish, then refuses every later one (they reject). For
   * a queue whose file is about to be set aside or replaced: nothing writes it again.
   */
  close(): Promise<void> {
    const done = this.pending.then(() => {
      this.closed = true
    })
    this.pending = done
    return done
  }

  /** Runs one change after the previous ones; memory follows the disk only once the write is done. */
  private commit(
    change: (ops: readonly OutboxOp[]) => readonly OutboxOp[] | null,
    acceptedEntryIds: readonly string[] = [],
  ): Promise<void> {
    const run = async () => {
      if (this.closed) throw new Error('Outbox: closed')
      const changed = change(this.ops)
      if (changed === null && acceptedEntryIds.length === 0) return
      const accepted = remember(this.state.accepted, acceptedEntryIds)
      const text = JSON.stringify({ version: VERSION, ops: changed ?? this.ops, acceptedEntryIds: accepted })
      await this.write(text)
      const saved = JSON.parse(text) as { ops: OutboxOp[]; acceptedEntryIds: string[] }
      this.state = deepFreeze({ ops: saved.ops, accepted: saved.acceptedEntryIds })
      this.acceptedSet = new Set(this.state.accepted)
    }
    const result = this.pending.then(run)
    this.pending = result.catch(() => undefined)
    return result
  }

  private async write(text: string): Promise<void> {
    const tmp = tmpPath(this.file)
    try {
      await this.fs.mkdir(dirname(this.file), { recursive: true })
      // flush: the bytes reach the disk (fsync) before the rename makes them the outbox, so a
      // power cut right after it can't leave a zero-filled or truncated outbox.json.
      await this.fs.writeFile(tmp, text, { encoding: 'utf8', flush: true })
      await renameWithRetry(this.fs, tmp, this.file)
    } catch (e) {
      await this.fs.rm(tmp, { force: true }).catch(() => undefined)
      throw e
    }
  }
}

const tmpPath = (file: string) => `${file}.tmp`

function corruptPath(file: string, now: Date): string {
  const stem = basename(file, extname(file))
  return join(dirname(file), `${stem}.corrupt-${now.toISOString().replace(/[:.]/g, '-')}.json`)
}

function errorCode(e: unknown): string | undefined {
  return e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : undefined
}

/** Windows refuses a rename for a moment while an antivirus or indexer holds the file. */
const TRANSIENT_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY'])

export async function renameWithRetry(fs: OutboxFs, from: string, to: string): Promise<void> {
  await withRetry(() => fs.rename(from, to))
}

/**
 * Deletes a file (a missing one is fine), retrying while Windows refuses for a moment: an
 * antivirus scans a screenshot it just saw written. A file that stays locked rejects.
 */
export async function removeWithRetry(fs: OutboxFs, path: string): Promise<void> {
  await withRetry(() => fs.rm(path, { force: true }))
}

/** Five tries over about 0.25 s, only for the transient Windows codes. */
async function withRetry(op: () => Promise<unknown>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await op()
      return
    } catch (e) {
      if (attempt >= 4 || !TRANSIENT_RENAME.has(errorCode(e) ?? '')) throw e
      await new Promise((resolve) => setTimeout(resolve, 15 * 2 ** attempt))
    }
  }
}

/**
 * The text of an outbox file holding `ops` (a queue set aside, with `extra` fields such as
 * its owner), readable by `readOutboxFile` and by `Outbox.open`.
 */
export function outboxFileText(
  ops: readonly OutboxOp[],
  acceptedEntryIds: readonly string[],
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({ ...extra, version: VERSION, ops, acceptedEntryIds })
}

/**
 * The queue in an outbox file read without opening it as the outbox (a set-aside one, for
 * instance): null when the file is missing or isn't an outbox. Other read errors reject.
 */
export async function readOutboxFile(
  fs: OutboxFs,
  file: string,
): Promise<{ ops: readonly OutboxOp[]; acceptedEntryIds: readonly string[]; raw: Record<string, unknown> } | null> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (e) {
    if (errorCode(e) === 'ENOENT') return null
    throw e
  }
  const state = parseOutbox(text)
  if (!state) return null
  return { ops: state.ops, acceptedEntryIds: state.accepted, raw: JSON.parse(text) as Record<string, unknown> }
}

const EMPTY: OutboxState = deepFreeze({ ops: [], accepted: [] })

/** A file without `acceptedEntryIds` (written before it existed) has none. */
function parseOutbox(text: string): OutboxState | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(data) || data.version !== VERSION || !Array.isArray(data.ops)) return null
  if (!data.ops.every(isOp)) return null
  const ops = data.ops as OutboxOp[]
  if (new Set(ops.map((o) => o.id)).size !== ops.length) return null
  const accepted = data.acceptedEntryIds ?? []
  if (!Array.isArray(accepted) || !accepted.every(isString)) return null
  return deepFreeze({ ops, accepted: remember([], accepted) })
}

/** Adds the ids as the most recent (lower-case, each once), keeping the latest MAX_ACCEPTED_ENTRIES. */
function remember(list: readonly string[], ids: readonly string[]): string[] {
  if (ids.length === 0) return [...list]
  const added = ids.map((id) => id.toLowerCase())
  const fresh = new Set(added)
  const next = [...list.filter((id) => !fresh.has(id)), ...fresh]
  return next.slice(-MAX_ACCEPTED_ENTRIES)
}

/** A plain copy with the defaults filled in; throws on a malformed op. */
function normalize(op: NewOutboxOp): OutboxOp {
  const meta = {
    id: op.id ?? randomUUID(),
    attempts: op.attempts ?? 0,
    nextAttemptAt: op.nextAttemptAt ?? DUE_NOW,
  }
  let out: unknown
  switch (op.kind) {
    case 'entry':
      out = { ...meta, kind: op.kind, entryId: op.entryId, body: op.body }
      break
    case 'blocks':
      out = { ...meta, kind: op.kind, blocks: op.blocks }
      break
    case 'screenshot':
      out = {
        ...meta,
        kind: op.kind,
        screenshotId: op.screenshotId,
        blockStart: op.blockStart,
        takenAt: op.takenAt,
        blurred: op.blurred,
        fullPath: op.fullPath,
        thumbPath: op.thumbPath,
      }
      break
  }
  if (!isOp(out)) throw new TypeError('Outbox: malformed op')
  return JSON.parse(JSON.stringify(out)) as OutboxOp
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isString = (v: unknown): v is string => typeof v === 'string'
const isStringOrNull = (v: unknown) => v === null || isString(v)

/**
 * The shape the sync engine relies on. Field contents (ids, instants, counts) are checked by
 * the API client's schemas when the op is sent; a failure there drops the op.
 */
function isOp(v: unknown): v is OutboxOp {
  if (!isRecord(v) || !isString(v.id) || v.id === '') return false
  if (typeof v.attempts !== 'number' || !Number.isInteger(v.attempts) || v.attempts < 0) return false
  if (!isString(v.nextAttemptAt) || Number.isNaN(Date.parse(v.nextAttemptAt))) return false
  switch (v.kind) {
    case 'entry': {
      const b = v.body
      return (
        isString(v.entryId) &&
        isRecord(b) &&
        isString(b.projectId) &&
        isStringOrNull(b.taskId) &&
        isString(b.startedAt) &&
        isStringOrNull(b.endedAt) &&
        isString(b.source)
      )
    }
    case 'blocks':
      return (
        Array.isArray(v.blocks) &&
        v.blocks.every((b) => isRecord(b) && isString(b.entryId) && isString(b.blockStart) && Array.isArray(b.apps))
      )
    case 'screenshot':
      return (
        isString(v.screenshotId) &&
        isString(v.blockStart) &&
        isString(v.takenAt) &&
        typeof v.blurred === 'boolean' &&
        isString(v.fullPath) &&
        isString(v.thumbPath)
      )
    default:
      return false
  }
}

function deepFreeze<T>(v: T): T {
  if (typeof v === 'object' && v !== null && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const child of Object.values(v)) deepFreeze(child)
  }
  return v
}
