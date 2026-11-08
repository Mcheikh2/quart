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

const VERSION = 1
const DUE_NOW = new Date(0).toISOString()

/**
 * The durable local queue of everything the server hasn't confirmed yet: entry changes,
 * activity blocks and screenshots. FIFO. Each change is written to disk before its promise
 * resolves, atomically (a tmp file in the same folder, then a rename), so a crash or power cut
 * leaves either the previous or the next queue, never half of one. Changes are applied one at
 * a time in call order; `head()`, `list()` and `size()` show the last written state.
 */
export class Outbox {
  private ops: readonly OutboxOp[]
  private pending: Promise<void> = Promise.resolve()

  private constructor(
    private readonly file: string,
    private readonly fs: OutboxFs,
    ops: readonly OutboxOp[],
    /**
     * Set when the file on disk couldn't be read as an outbox: it was moved to this path (never
     * deleted) and this outbox started empty. The caller decides how to surface it.
     */
    readonly corruptBackup: string | null,
  ) {
    this.ops = ops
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
      if (errorCode(e) === 'ENOENT') return new Outbox(file, fs, [], null)
      throw e
    }
    const ops = parseOutbox(text)
    if (ops) return new Outbox(file, fs, ops, null)
    const backup = corruptPath(file, (opts.now ?? (() => new Date()))())
    await renameWithRetry(fs, file, backup)
    return new Outbox(file, fs, [], backup)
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

  /** Removes the op; an unknown id is a no-op. */
  ack(id: string): Promise<void> {
    return this.commit((ops) => (ops.some((o) => o.id === id) ? ops.filter((o) => o.id !== id) : null))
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

  /** Rewrites the whole queue in one atomic write (the sync engine's multi-op recoveries). */
  edit(fn: (ops: readonly OutboxOp[]) => readonly NewOutboxOp[]): Promise<void> {
    return this.commit((ops) => {
      const next = fn(ops).map(normalize)
      if (new Set(next.map((o) => o.id)).size !== next.length) throw new Error('Outbox: duplicate op id')
      return next
    })
  }

  /** Runs one change after the previous ones; memory follows the disk only once the write is done. */
  private commit(change: (ops: readonly OutboxOp[]) => readonly OutboxOp[] | null): Promise<void> {
    const run = async () => {
      const next = change(this.ops)
      if (next === null) return
      const text = JSON.stringify({ version: VERSION, ops: next })
      await this.write(text)
      this.ops = deepFreeze((JSON.parse(text) as { ops: OutboxOp[] }).ops)
    }
    const result = this.pending.then(run)
    this.pending = result.catch(() => undefined)
    return result
  }

  private async write(text: string): Promise<void> {
    const tmp = tmpPath(this.file)
    try {
      await this.fs.mkdir(dirname(this.file), { recursive: true })
      await this.fs.writeFile(tmp, text, 'utf8')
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

async function renameWithRetry(fs: OutboxFs, from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to)
      return
    } catch (e) {
      if (attempt >= 4 || !TRANSIENT_RENAME.has(errorCode(e) ?? '')) throw e
      await new Promise((resolve) => setTimeout(resolve, 15 * 2 ** attempt))
    }
  }
}

function parseOutbox(text: string): OutboxOp[] | null {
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
  return deepFreeze(ops)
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
