import { EventEmitter } from 'node:events'
import * as fsp from 'node:fs/promises'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  blockUploadSchema,
  type BlockUpload,
  type EntryDto,
  type EntryUpsert,
  type MeResponse,
  type OwnSummary,
  type ScreenshotDeleteResponse,
  type ScreenshotDto,
  type ScreenshotUploadRequest,
  type TrackingSettings,
} from '@quart/shared'
import { QuartApiError, QuartNetworkError } from '../src/main/api/errors'
import type { InputKind } from '../src/main/os/input-hook'
import { ServerSetting } from '../src/main/config/server-setting'
import { Tracker, trackerBridge, type TrackerDeps } from '../src/main/tracker'

const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const U2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const P1 = '44444444-4444-4444-8444-444444444444'
const P2 = '55555555-5555-4555-8555-555555555555'
const K1 = '66666666-6666-4666-8666-666666666666'
const S1 = '77777777-7777-4777-8777-777777777777'
const E9 = '99999999-9999-4999-8999-999999999999'
const DAY = '2026-11-09'
const SEC = 1000
const MIN = 60_000
/** An instant of DAY, e.g. at('09:05:00'). */
const at = (hms: string) => Date.parse(`${DAY}T${hms}.000Z`)
const iso = (hms: string) => new Date(at(hms)).toISOString()

const FR_OFFLINE = 'Connexion nécessaire pour supprimer une capture.'

const tracking = (over: Partial<TrackingSettings> = {}): TrackingSettings => ({
  screenshotsPer10Min: 1,
  blurScreenshots: false,
  idleMinutes: 5,
  trackWindowTitles: false,
  trackFullUrls: false,
  ...over,
})
const meOf = (
  userId = U1,
  over: { tracking?: Partial<TrackingSettings>; status?: MeResponse['company']['status']; locale?: 'fr' | 'en' } = {},
): MeResponse => ({
  user: { id: userId, name: userId === U1 ? 'Sara' : 'Noa', email: 'sara@demo.quart', locale: over.locale ?? 'fr' },
  membership: { id: 'm1', role: 'employee' },
  company: {
    id: 'c1',
    name: 'Demo',
    timezone: 'Europe/Paris',
    status: over.status ?? 'active',
    tracking: tracking(over.tracking),
  },
  projects: [
    { id: P1, name: 'Site', tasks: [{ id: K1, name: 'Design' }] },
    { id: P2, name: 'App', tasks: [] },
  ],
})

/** Fake timers: `scheduleEvery` callbacks fire as the fake clock advances, then the tracker settles. */
class FakeTime {
  now: number
  settle: () => Promise<void> = async () => undefined
  private timers: Array<{ ms: number; fn: () => unknown; next: number; on: boolean }> = []
  constructor(start: number) {
    this.now = start
  }
  clock = { now: () => new Date(this.now) }
  scheduleEvery = (ms: number, fn: () => unknown): (() => void) => {
    const t = { ms, fn, next: this.now + ms, on: true }
    this.timers.push(t)
    return () => {
      t.on = false
    }
  }
  active(): number {
    return this.timers.filter((t) => t.on).length
  }
  async advance(ms: number): Promise<void> {
    const end = this.now + ms
    for (;;) {
      const live = this.timers.filter((t) => t.on)
      const next = Math.min(...live.map((t) => t.next))
      if (!Number.isFinite(next) || next > end) break
      this.now = next
      for (const t of live) {
        if (!t.on || t.next !== next) continue
        t.next += t.ms
        await t.fn()
      }
      await this.settle()
    }
    this.now = end
    await this.settle()
  }
  /** Runs the callbacks of every interval of `ms` now, as a real interval firing in between would. */
  async fire(ms: number): Promise<void> {
    for (const t of this.timers.filter((x) => x.on && x.ms === ms)) await t.fn()
  }
  /** The machine sleeps: no timer fires, and each interval resumes from the wake-up. */
  sleep(ms: number): void {
    this.now += ms
    for (const t of this.timers) t.next = this.now + t.ms
  }
}

function makeHook(time: FakeTime) {
  let cb: ((k: InputKind, at: Date) => void) | null = null
  return {
    start: vi.fn((fn: (k: InputKind, at: Date) => void) => {
      cb = fn
    }),
    stop: vi.fn(() => {
      cb = null
    }),
    get active() {
      return cb !== null
    },
    fire(kind: InputKind = 'keyboard') {
      cb?.(kind, time.clock.now())
    },
  }
}

function makeClient(time: FakeTime) {
  const entries = new Map<string, EntryDto>()
  const blockCalls: Array<{ at: number; blocks: BlockUpload[] }> = []
  const shotCalls: Array<{ at: number; req: ScreenshotUploadRequest }> = []
  const serverUpsert = async (id: string, body: EntryUpsert): Promise<EntryDto> => {
    // Like the server: without the device token the request is refused.
    if (!tokens.value) throw new QuartApiError(401, 'unauthorized')
    const dto = { ...body, id, workDay: DAY }
    entries.set(id, dto)
    return dto
  }
  const client = {
    entries,
    blockCalls,
    shotCalls,
    serverUpsert,
    // The fake Clerk's token names the person it signed in (`signInAs`).
    deviceExchange: vi.fn(async (req: { clerkToken: string }) => {
      const email = req.clerkToken.replace(/^clerk:/, '')
      return { token: `tok-${email}`, me: meOf(email.startsWith('noa') ? U2 : U1) }
    }),
    me: vi.fn(async () => meOf()),
    ownSummary: vi.fn(
      async (): Promise<OwnSummary> => ({
        today: { workDay: DAY, workedSeconds: 3600, activity: 0.5 },
        week: { workedSeconds: 7200 },
      }),
    ),
    listScreenshots: vi.fn(async (_day: string): Promise<ScreenshotDto[]> => []),
    deleteScreenshot: vi.fn(async (_id: string): Promise<ScreenshotDeleteResponse> => {
      throw new QuartApiError(404, 'not_found')
    }),
    heartbeat: vi.fn(async () => undefined),
    upsertEntry: vi.fn(serverUpsert),
    getEntry: vi.fn(async (id: string): Promise<EntryDto> => {
      const e = entries.get(id)
      if (!e) throw new QuartApiError(404, 'not_found')
      return e
    }),
    running: vi.fn(async () => ({ entry: [...entries.values()].find((e) => e.endedAt === null) ?? null })),
    uploadBlocks: vi.fn(async (blocks: BlockUpload[]) => {
      blockCalls.push({ at: time.now, blocks })
      return { accepted: blocks.length, rejected: [] }
    }),
    requestScreenshotUpload: vi.fn(async (req: ScreenshotUploadRequest) => {
      shotCalls.push({ at: time.now, req })
      return {
        upload: { url: 'https://store.test/full', headers: {} },
        thumbUpload: { url: 'https://store.test/thumb', headers: {} },
      }
    }),
    putObject: vi.fn(async () => undefined),
    registerScreenshot: vi.fn(async (req: { screenshotId: string; blockStart: string; takenAt: string; blurred: boolean }) => ({
      id: req.screenshotId,
      blockStart: req.blockStart,
      takenAt: req.takenAt,
      blurred: req.blurred,
      thumbUrl: 'https://store.test/thumb?signed',
      deletable: false,
    })),
  }
  return client
}

let dir: string
let time: FakeTime
let client: ReturnType<typeof makeClient>
let hook: ReturnType<typeof makeHook>
let power: EventEmitter
let tokens: { value: string | null; load(): Promise<string | null>; save(t: string): Promise<void>; clear(): Promise<void> }
let sampleCalls: Array<{ at: number; includeTitle: boolean }>
let captureCalls: number[]
let encodeCalls: Array<{ at: number; blur: boolean }>
let ids: number
let logs: unknown[][]
let trackers: Tracker[]

const sampler = {
  sample: vi.fn(async (opts: { includeTitle: boolean }) => {
    sampleCalls.push({ at: time.now, includeTitle: opts.includeTitle })
    return { app: 'Code', title: opts.includeTitle ? 'notes.md' : null }
  }),
}
const capturer = {
  captureAll: vi.fn(async () => {
    captureCalls.push(time.now)
    return {
      displays: [{ id: '1', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
      images: new Map([['1', Buffer.from('png')]]),
    }
  }),
}
const encode = vi.fn(async (_images: Map<string, Buffer>, opts: { blur: boolean }) => {
  encodeCalls.push({ at: time.now, blur: opts.blur })
  return { full: Buffer.from('full-webp'), thumb: Buffer.from('thumb-webp'), width: 1920, height: 1080 }
})

const newId = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`
/** Set to make writes of the outbox fail (a full disk, a locked file). */
let failOutboxWrites = false
/** Deletes of screenshot files refused as EBUSY (an antivirus scanning a file it just saw). */
let busyShotDeletes = 0
/** Called before each file write with its path and text; a returned promise holds the write. */
let holdWrite: ((path: string, text: string) => Promise<void> | void) | null = null
/** A file name whose delete Windows keeps refusing (EBUSY). */
let lockedFile: string | null = null
const fs = {
  ...fsp,
  writeFile: (async (...a: Parameters<typeof fsp.writeFile>) => {
    if (failOutboxWrites && String(a[0]).includes("outbox.json")) throw new Error("disk full")
    if (holdWrite) await holdWrite(String(a[0]), String(a[1]))
    return fsp.writeFile(...a)
  }) as typeof fsp.writeFile,
  rm: (async (...a: Parameters<typeof fsp.rm>) => {
    if (lockedFile && basename(String(a[0])) === lockedFile) {
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' })
    }
    if (busyShotDeletes > 0 && String(a[0]).includes('pending-shots')) {
      busyShotDeletes--
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' })
    }
    return fsp.rm(...a)
  }) as typeof fsp.rm,
}
/** Who the fake Clerk sign-in signs in next: its token names them, and the exchange gives their key. */
let clerkAs = 'sara@demo.quart'
const clerk = {
  getToken: vi.fn(async () => `clerk:${clerkAs}`),
  signOut: vi.fn(async () => undefined),
}
/** Signs in through the fake Clerk as `email` (the sign-in itself takes no credentials). */
function signInAs(tr: Tracker, email: string) {
  clerkAs = email
  return tr.signIn()
}

const deps = (): TrackerDeps => ({
  dataDir: dir,
  fs,
  clock: time.clock,
  scheduleEvery: time.scheduleEvery,
  rand: () => 0.5,
  newId,
  powerMonitor: power,
  client: client as never,
  tokens,
  tokenSource: clerk,
  inputHook: hook,
  sampler,
  capturer,
  encode,
  platform: 'windows',
  deviceName: 'PC-SARA',
  systemLocale: 'en',
  customServer: true,
  log: (...a: unknown[]) => void logs.push(a),
})

/** A started tracker; signed in as Sara unless `signedOut`. */
async function boot(opts: { signedOut?: boolean } = {}): Promise<Tracker> {
  const tr = new Tracker(deps())
  trackers.push(tr)
  time.settle = () => tr.settled()
  await tr.start()
  if (!opts.signedOut) expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
  await tr.settled()
  return tr
}

/** An active person: one keystroke each second for `ms`. */
async function work(ms: number): Promise<void> {
  for (let i = 0; i < ms / SEC; i++) {
    await time.advance(SEC)
    hook.fire()
  }
  await time.settle()
}
/** Advance the fake clock to an instant of DAY (no input). */
const until = (hms: string) => time.advance(at(hms) - time.now)
/** Work until an instant of DAY. */
const workUntil = (hms: string) => work(at(hms) - time.now)

const upserts = () => client.upsertEntry.mock.calls.map(([id, b]) => ({ id, ...b }))
/** The last uploaded version of each slot, by blockStart. */
const lastBlocks = () => {
  const m = new Map<string, BlockUpload>()
  for (const c of client.blockCalls) for (const b of c.blocks) m.set(b.blockStart, b)
  return m
}
const firstUploadAt = (blockStart: string) =>
  client.blockCalls.find((c) => c.blocks.some((b) => b.blockStart === blockStart))?.at
/** Entry changes still waiting in outbox.json. */
const queuedEntries = async (): Promise<Array<EntryUpsert & { id: string }>> => {
  try {
    const { ops } = JSON.parse(await readFile(join(dir, 'outbox.json'), 'utf8')) as {
      ops: Array<{ kind: string; entryId?: string; body?: EntryUpsert }>
    }
    return ops.flatMap((o) => (o.kind === 'entry' && o.body ? [{ id: o.entryId!, ...o.body }] : []))
  } catch {
    return []
  }
}
/** Log lines the current test expects (the rest fail it). */
let allowedLogs: RegExp[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quart-tracker-'))
  time = new FakeTime(at('09:00:00'))
  client = makeClient(time)
  hook = makeHook(time)
  power = new EventEmitter()
  let value: string | null = null
  tokens = {
    get value() {
      return value
    },
    set value(v) {
      value = v
    },
    load: async () => value,
    save: async (t: string) => {
      value = t
    },
    clear: async () => {
      value = null
    },
  }
  sampleCalls = []
  captureCalls = []
  encodeCalls = []
  ids = 0
  logs = []
  trackers = []
  allowedLogs = []
  failOutboxWrites = false
  busyShotDeletes = 0
  holdWrite = null
  lockedFile = null
  sampler.sample.mockClear()
  capturer.captureAll.mockClear()
  encode.mockClear()
  clerkAs = 'sara@demo.quart'
  clerk.getToken.mockClear()
  clerk.signOut.mockClear()
})
afterEach(async () => {
  for (const tr of trackers) {
    await tr.settled()
    tr.dispose()
  }
  await rm(dir, { recursive: true, force: true })
  // Anything the tracker logged that the test didn't expect is a bug.
  const unexpected = logs.map((l) => String(l[0])).filter((m) => !allowedLogs.some((r) => r.test(m)))
  expect(unexpected).toEqual([])
})

describe('Tracker: tracking only while the timer runs', () => {
  it('no input, sampling or capture while stopped', async () => {
    const tr = await boot()
    await until('09:12:00')
    expect(hook.start).not.toHaveBeenCalled()
    expect(sampleCalls).toEqual([])
    expect(captureCalls).toEqual([])

    await tr.startTimer(P1, null)
    expect(hook.active).toBe(true)
    await work(MIN)
    await time.advance(MIN)
    const lateInput = hook.start.mock.calls[0]![0]
    await tr.stop()
    await tr.settled()
    expect(hook.active).toBe(false)
    const samples = sampleCalls.length
    expect(samples).toBeGreaterThan(0)
    const stoppedBlock = lastBlocks().get(iso('09:10:00'))!
    expect(stoppedBlock.trackedSeconds).toBe(120)

    // A callback the OS hook delivers after the stop is ignored.
    await time.advance(5 * SEC)
    const activity = tr.view().today.activity
    lateInput('keyboard', new Date(time.now - SEC))
    expect(tr.view().today.activity).toBe(activity)
    await until('09:40:00')
    expect(hook.active).toBe(false)
    expect(hook.start).toHaveBeenCalledTimes(1)
    expect(sampleCalls.length).toBe(samples)
    // 09:15 and 09:25 and 09:35 were planned shot times, but the timer was stopped.
    expect(captureCalls).toEqual([])
    expect(lastBlocks().get(iso('09:10:00'))).toEqual(stoppedBlock)
  })

  it('no input, sampling or capture while signed out', async () => {
    const tr = await boot({ signedOut: true })
    expect(tr.view().signedIn).toBe(false)
    await until('09:20:00')
    await expect(tr.startTimer(P1, null)).rejects.toThrow()
    expect(hook.start).not.toHaveBeenCalled()
    expect(sampleCalls).toEqual([])
    expect(captureCalls).toEqual([])
    expect(time.active()).toBe(0)

    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.startTimer(P1, null)
    await work(MIN)
    await tr.signOut()
    await tr.settled()
    expect(tr.view().signedIn).toBe(false)
    expect(hook.active).toBe(false)
    // The stop went out before the token was forgotten (the fake server refuses calls without it).
    expect(upserts().map((u) => u.endedAt)).toEqual([null, iso('09:21:00')])
    expect(tr.view().pending).toBe(0)
    expect(tokens.value).toBeNull()
    const samples = sampleCalls.length
    await until('09:50:00')
    expect(sampleCalls.length).toBe(samples)
    expect(captureCalls).toEqual([])
    expect(time.active()).toBe(0)
    await expect(tr.startTimer(P1, null)).rejects.toThrow()
    expect(hook.start).toHaveBeenCalledTimes(1)
  })

  it('no input, sampling or capture while the idle prompt is open', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    const lateInput = hook.start.mock.calls[0]![0]
    await workUntil('09:01:00')
    await until('09:06:00')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
    expect(hook.active).toBe(false)
    const samples = sampleCalls.length
    const captures = captureCalls.length // the 09:05 shot came before the prompt
    lateInput('keyboard', time.clock.now())
    await until('09:21:00') // 09:15 was a planned shot time
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
    expect(hook.active).toBe(false)
    expect(hook.start).toHaveBeenCalledTimes(1)
    expect(sampleCalls.length).toBe(samples)
    expect(captureCalls.length).toBe(captures)
  })
})

describe('Tracker: blocks and screenshots', () => {
  it('block flushed at each 10-minute boundary and on stop', async () => {
    const tr = await boot()
    await tr.startTimer(P1, K1)
    const e1 = tr.view().timer.status === 'running' ? (tr.view().timer as { entryId: string }).entryId : ''
    await workUntil('09:25:00')
    await tr.stop()
    await tr.settled()

    expect(firstUploadAt(iso('09:00:00'))).toBeLessThanOrEqual(at('09:10:02'))
    expect(firstUploadAt(iso('09:10:00'))).toBeLessThanOrEqual(at('09:20:02'))
    expect(firstUploadAt(iso('09:20:00'))).toBe(at('09:25:00'))
    const blocks = lastBlocks()
    expect([...blocks.keys()]).toEqual([iso('09:00:00'), iso('09:10:00'), iso('09:20:00')])
    expect([...blocks.values()].map((b) => b.trackedSeconds)).toEqual([600, 600, 300])
    for (const b of blocks.values()) {
      expect(blockUploadSchema.safeParse(b).success).toBe(true)
      expect(b.entryId).toBe(e1)
      expect(b.activeSeconds).toBeGreaterThan(250)
      expect(b.apps[0]).toMatchObject({ kind: 'app', name: 'Code' })
      expect(b.apps[0]).not.toHaveProperty('title')
    }
    expect(tr.view().pending).toBe(0)
  })

  it('shots captured only while tracking, at planned times', async () => {
    const tr = await boot()
    await until('09:02:00')
    await tr.startTimer(P1, null)
    await workUntil('09:12:00')
    await tr.stop()
    await until('09:17:00')
    await tr.startTimer(P1, null)
    await workUntil('09:27:00')
    await tr.stop()
    await tr.settled()

    // rand() = 0.5 plans one shot 5 minutes into each block.
    expect(captureCalls).toEqual([at('09:05:00'), at('09:25:00')])
    expect(client.shotCalls.map((c) => [c.req.blockStart, c.req.takenAt])).toEqual([
      [iso('09:00:00'), iso('09:05:00')],
      [iso('09:20:00'), iso('09:25:00')],
    ])
    expect(client.registerScreenshot.mock.calls.map(([r]) => r.blurred)).toEqual([false, false])
    // Uploaded files are removed from pending-shots.
    expect(await readdir(join(dir, 'pending-shots'))).toEqual([])
  })

  it('an uploaded screenshot is removed even when its file is held for a moment', async () => {
    const tr = await boot()
    busyShotDeletes = 2
    await tr.startTimer(P1, null)
    await workUntil('09:06:00')
    expect(client.registerScreenshot).toHaveBeenCalledTimes(1)
    expect(busyShotDeletes).toBe(0)
    expect(await readdir(join(dir, 'pending-shots'))).toEqual([])
  })

  it('at launch, screenshot files no queued op refers to are deleted; queued and set-aside ones stay', async () => {
    const shots = join(dir, 'pending-shots')
    await fsp.mkdir(shots, { recursive: true })
    const names = ['orphan.webp', 'orphan-thumb.webp', 'queued.webp', 'queued-thumb.webp', 'aside.webp', 'aside-thumb.webp']
    for (const n of names) await writeFile(join(shots, n), 'webp')
    const op = (id: string, name: string) => ({
      id,
      kind: 'screenshot',
      screenshotId: S1,
      blockStart: iso('08:50:00'),
      takenAt: iso('08:55:00'),
      blurred: false,
      fullPath: join(shots, `${name}.webp`),
      thumbPath: join(shots, `${name}-thumb.webp`),
      attempts: 0,
      nextAttemptAt: new Date(0).toISOString(),
    })
    await writeFile(join(dir, 'outbox.json'), JSON.stringify({ version: 1, ops: [op('op-1', 'queued')], acceptedEntryIds: [] }))
    await writeFile(
      join(dir, `outbox.prev-${U2}-2026-11-08T17-00-00-000Z.json`),
      JSON.stringify({ version: 1, ops: [op('op-2', 'aside')], acceptedEntryIds: [] }),
    )
    await boot({ signedOut: true })
    expect((await readdir(shots)).sort()).toEqual(['aside-thumb.webp', 'aside.webp', 'queued-thumb.webp', 'queued.webp'])
  })
})

describe('Tracker: sleep and idle', () => {
  it('suspend/resume excludes the sleep gap and prompts idle', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:03:00')
    power.emit('suspend')
    await tr.settled()
    expect(hook.active).toBe(false)
    time.sleep(17 * MIN)
    power.emit('resume')
    await tr.settled()
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:03:00') })
    expect(hook.active).toBe(false)
    // The 09:00 block ended during the sleep, but the idle decision is pending.
    expect(lastBlocks().get(iso('09:00:00'))?.trackedSeconds).not.toBe(600)

    await until('09:21:00')
    await tr.resolveIdle('keep')
    expect(tr.view().idlePrompt).toBeNull()
    expect(hook.active).toBe(true)
    await workUntil('09:30:30')
    await tr.stop()
    await tr.settled()

    const blocks = lastBlocks()
    expect(blocks.get(iso('09:00:00'))).toMatchObject({ trackedSeconds: 180, idleSeconds: 0 })
    expect(blocks.has(iso('09:10:00'))).toBe(false)
    expect(blocks.get(iso('09:20:00'))).toMatchObject({ trackedSeconds: 600, idleSeconds: 60 })
    // Keep: the entry runs on through the sleep; only the person's stop closes it.
    expect(upserts().map((u) => u.endedAt)).toEqual([null, iso('09:30:30')])
  })

  it('a short sleep is never counted and does not prompt', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:03:00')
    power.emit('suspend')
    time.sleep(2 * MIN)
    power.emit('resume')
    await tr.settled()
    expect(tr.view().idlePrompt).toBeNull()
    expect(hook.active).toBe(true)
    await workUntil('09:10:30')
    expect(lastBlocks().get(iso('09:00:00'))?.trackedSeconds).toBe(480)
  })

  it('a clock jump without power events is treated as a sleep', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:03:00')
    // Shorter than idleMinutes, so only the jump detection keeps it out of the tracked time.
    time.sleep(2 * MIN)
    await workUntil('09:10:30')
    expect(tr.view().idlePrompt).toBeNull()
    // Not counted from the last tick before (09:03:00) to the first late one (09:05:01).
    expect(lastBlocks().get(iso('09:00:00'))?.trackedSeconds).toBe(479)

    time.sleep(20 * MIN)
    await time.advance(SEC)
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:10:30') })
    expect(hook.active).toBe(false)
  })

  it('discard_continue stops at idleSince and starts a new entry', async () => {
    const tr = await boot()
    await tr.startTimer(P1, K1)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:03:00')
    await until('09:08:00')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:03:00') })
    await until('09:12:00')
    // Not complete-flushed while the decision is pending (a later stop can't fix it).
    expect(lastBlocks().get(iso('09:00:00'))?.trackedSeconds ?? 0).toBeLessThan(600)

    await tr.resolveIdle('discard_continue')
    await tr.settled()
    const timer = tr.view().timer
    expect(timer).toMatchObject({ status: 'running', projectId: P1, taskId: K1, startedAt: iso('09:12:00') })
    const e2 = (timer as { entryId: string }).entryId
    expect(e2).not.toBe(e1)
    expect(upserts()).toEqual([
      expect.objectContaining({ id: e1, startedAt: iso('09:00:00'), endedAt: null }),
      expect.objectContaining({ id: e1, endedAt: iso('09:03:00') }),
      expect.objectContaining({ id: e2, projectId: P1, taskId: K1, startedAt: iso('09:12:00'), endedAt: null }),
    ])
    expect(lastBlocks().get(iso('09:00:00'))).toMatchObject({ entryId: e1, trackedSeconds: 180 })
    // The 09:05 shot fell inside the discarded span: never uploaded, its files deleted.
    expect(captureCalls).toEqual([at('09:05:00')])
    expect(client.shotCalls).toEqual([])
    expect(await readdir(join(dir, 'pending-shots'))).toEqual([])

    await workUntil('09:20:30')
    expect(lastBlocks().get(iso('09:10:00'))).toMatchObject({ entryId: e2, trackedSeconds: 480 })
  })

  it('discard_stop stops at idleSince', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:02:00')
    await until('09:09:00')
    await tr.resolveIdle('discard_stop')
    await tr.settled()
    expect(tr.view().timer.status).toBe('stopped')
    expect(hook.active).toBe(false)
    expect(upserts().map((u) => u.endedAt)).toEqual([null, iso('09:02:00')])
    expect(lastBlocks().get(iso('09:00:00'))?.trackedSeconds).toBe(120)
  })

  it('a switch while the prompt is open stops at idleSince first; if that fails the prompt stays', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:01:00')
    await until('09:06:00')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
    failOutboxWrites = true
    await expect(tr.switchTo(P2, null)).rejects.toThrow('disk full')
    failOutboxWrites = false
    // Nothing could be written: the question stays open, nothing is sensed, the old entry runs.
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
    expect(tr.view().timer).toMatchObject({ status: 'running', entryId: e1 })
    expect(hook.active).toBe(false)

    await until('09:07:00')
    await tr.switchTo(P2, null)
    await tr.settled()
    expect(tr.view().idlePrompt).toBeNull()
    expect(tr.view().timer).toMatchObject({ status: 'running', projectId: P2, startedAt: iso('09:07:00') })
    expect(upserts().map((u) => [u.id === e1, u.projectId, u.endedAt])).toEqual([
      [true, P1, null],
      [true, P1, iso('09:01:00')],
      [false, P2, null],
    ])
    expect(hook.active).toBe(true)
    // The 09:05 shot fell in the discarded span.
    expect(client.shotCalls).toEqual([])
  })

  it('an adopted tail while the prompt is open keeps the prompt open and sensing off', async () => {
    const tr = await boot()
    // A deletion on the web cut [09:10, 09:20) out of the entry: it ends at 09:10, its tail runs from 09:20.
    const tail: EntryDto = { id: E9, projectId: P1, taskId: null, startedAt: iso('09:20:00'), endedAt: null, source: 'desktop', workDay: DAY }
    client.upsertEntry.mockRejectedValue(new QuartApiError(503, 'unavailable'))
    await tr.startTimer(P1, null)
    await workUntil('09:01:00')
    await until('09:21:00')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
    // The queued start is finally answered "closed"; the server's tail is adopted
    // (entry_reconciled + running_adopted in one batch).
    client.upsertEntry.mockImplementation(async (id, body) => ({ ...body, id, workDay: DAY, endedAt: iso('09:10:00') }))
    client.running.mockResolvedValue({ entry: tail })
    await until('09:28:00')
    expect(tr.view().timer).toMatchObject({ status: 'running', entryId: E9 })
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
    expect(hook.active).toBe(false)
    expect(hook.start).toHaveBeenCalledTimes(1)
    expect(upserts().every((u) => u.endedAt === null)).toBe(true)

    // The question is still the person's: keep counts the span under the adopted entry.
    await tr.resolveIdle('keep')
    expect(hook.active).toBe(true)
    expect(tr.view().timer).toMatchObject({ status: 'running', entryId: E9 })
  })

  for (const how of ['quit', 'sign-out', '401'] as const) {
    it(`an unanswered prompt is discarded on ${how}: the entry stops at idleSince, held shots go`, async () => {
      const tr = await boot()
      await tr.startTimer(P1, null)
      await workUntil('09:02:00')
      await until('09:07:30')
      expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:02:00') })
      expect(captureCalls).toEqual([at('09:05:00')]) // held: taken in the idle span
      if (how === 'quit') await tr.shutdown()
      else if (how === 'sign-out') await tr.signOut()
      else {
        client.heartbeat.mockRejectedValue(new QuartApiError(401, 'unauthorized'))
        await until('09:08:00')
      }
      await tr.settled()
      const stops = [...upserts(), ...(await queuedEntries())].flatMap((u) => (u.endedAt ? [u.endedAt] : []))
      expect(stops.length).toBeGreaterThan(0)
      expect(new Set(stops)).toEqual(new Set([iso('09:02:00')]))
      expect(tr.view().idlePrompt).toBeNull()
      expect(client.shotCalls).toEqual([])
      expect(await readdir(join(dir, 'pending-shots'))).toEqual([])
    })
  }

  it('a session end (Windows shutting down) queues the stop at that instant and the open block, once', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:07:30')
    // The network hangs: a session that ends now can't wait for it, the queue must hold it all.
    let release!: () => void
    const hang = new Promise<never>((_, reject) => {
      release = () => reject(new QuartNetworkError('offline'))
    })
    client.upsertEntry.mockImplementation(() => hang)
    client.uploadBlocks.mockImplementation(() => hang)
    // Windows asks, then ends the session while the first shutdown still runs.
    const first = tr.shutdown({ drainMs: 0 })
    expect(tr.shutdown({ drainMs: 0 })).toBe(first)
    await first
    release()
    expect(await queuedEntries()).toEqual([expect.objectContaining({ id: e1, endedAt: iso('09:07:30') })])
    const { ops } = JSON.parse(await readFile(join(dir, 'outbox.json'), 'utf8')) as { ops: Array<{ kind: string; blocks?: BlockUpload[] }> }
    expect(ops.filter((o) => o.kind === 'blocks').flatMap((o) => o.blocks!).map((b) => [b.blockStart, b.trackedSeconds])).toEqual([
      [iso('09:00:00'), 450],
    ])
    expect(hook.active).toBe(false)
    expect(time.active()).toBe(0)
  })

  it('nothing is recorded after the Stop press, even while the stop is being written', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:04:59')
    const pressed = tr.stop() // the outbox write is still in flight below
    expect(hook.active).toBe(false)
    const samples = sampleCalls.length
    await time.advance(SEC) // 09:05:00: a planned shot and a sample tick
    await pressed
    await tr.settled()
    expect(captureCalls).toEqual([])
    expect(sampleCalls.length).toBe(samples)
    expect(lastBlocks().get(iso('09:00:00'))?.trackedSeconds).toBe(299)
  })

  it('keep counts idle seconds', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:02:00')
    await until('09:07:00')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:02:00') })
    await until('09:08:00')
    await tr.resolveIdle('keep')
    await workUntil('09:10:30')

    const b = lastBlocks().get(iso('09:00:00'))!
    expect(b).toMatchObject({ trackedSeconds: 600, idleSeconds: 360 })
    // Input each second 09:00:01–09:02:00 and 09:08:01–09:09:59.
    expect(b.activeSeconds).toBe(239)
    expect(upserts().map((u) => u.endedAt)).toEqual([null])
    // The 09:05 shot was kept with the time.
    expect(client.shotCalls.map((c) => c.req.takenAt)).toEqual([iso('09:05:00')])
  })

  it('a restart after a long gap while running prompts idle from the last sign of life', async () => {
    const first = await boot()
    await first.startTimer(P1, null)
    await workUntil('09:04:30')
    first.dispose() // killed: no stop, no shutdown
    time.sleep(40 * MIN)

    const tr = new Tracker(deps())
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    await tr.settled()
    expect(tr.view().signedIn).toBe(true)
    expect(tr.view().timer.status).toBe('running')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:04:00') })
    expect(hook.active).toBe(false)
  })
})

describe('Tracker: settings', () => {
  it('a title read while the company turns titles off is not kept', async () => {
    client.me.mockResolvedValue(meOf(U1, { tracking: { trackWindowTitles: true } }))
    const tr = await boot()
    await tr.startTimer(P1, null)
    sampler.sample.mockImplementationOnce(async (opts: { includeTitle: boolean }) => {
      sampleCalls.push({ at: time.now, includeTitle: opts.includeTitle })
      // While the window is being read, a settings refresh turns titles off.
      client.me.mockResolvedValue(meOf(U1, { tracking: { trackWindowTitles: false } }))
      await time.fire(10 * MIN)
      return { app: 'Secrets', title: opts.includeTitle ? 'secret.md' : null }
    })
    await workUntil('09:00:30') // the 09:00:05 sample is that one
    expect(sampleCalls[0]).toEqual({ at: at('09:00:05'), includeTitle: true })
    // Titles come back on before the block is sent, so only the sample-time check protects it.
    client.me.mockResolvedValue(meOf(U1, { tracking: { trackWindowTitles: true } }))
    await time.fire(10 * MIN)
    await workUntil('09:00:40')
    await tr.stop()
    await tr.settled()
    const apps = lastBlocks().get(iso('09:00:00'))!.apps
    expect(apps.find((a) => a.name === 'Secrets')).toEqual({ kind: 'app', name: 'Secrets', seconds: 5 })
    expect(apps.find((a) => a.name === 'Code')?.title).toBe('notes.md')
  })

  it('titles already held in an open block are not sent once titles are turned off', async () => {
    client.me.mockResolvedValue(meOf(U1, { tracking: { trackWindowTitles: true } }))
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:01:00')
    expect(sampleCalls.every((s) => s.includeTitle)).toBe(true)
    client.me.mockResolvedValue(meOf(U1, { tracking: { trackWindowTitles: false } }))
    await time.fire(10 * MIN)
    await tr.stop()
    await tr.settled()
    const block = lastBlocks().get(iso('09:00:00'))!
    expect(block.apps).toEqual([{ kind: 'app', name: 'Code', seconds: 60 }])
  })

  it('settings change applies from the next block', async () => {
    time = new FakeTime(at('09:03:00'))
    client = makeClient(time)
    hook = makeHook(time)
    const tr = await boot()
    await tr.startTimer(P1, null)
    client.me.mockResolvedValue(meOf(U1, { tracking: { screenshotsPer10Min: 2, trackWindowTitles: true } }))
    await workUntil('09:13:30') // the 10-minute refresh ran at 09:13
    expect(client.me).toHaveBeenCalledTimes(2)
    await workUntil('09:29:00')

    const titled = sampleCalls.filter((s) => s.includeTitle).map((s) => s.at)
    expect(titled.length).toBeGreaterThan(0)
    expect(Math.min(...titled)).toBeGreaterThanOrEqual(at('09:20:00'))
    expect(sampleCalls.filter((s) => s.at >= at('09:20:05')).every((s) => s.includeTitle)).toBe(true)
    // One shot in each block until 09:20, then two (rand 0.5: 4 min 30 and 5 min 30 in).
    expect(captureCalls).toEqual([at('09:05:00'), at('09:15:00'), at('09:24:30'), at('09:25:30')])
  })

  it('privacy-reducing settings apply at once', async () => {
    time = new FakeTime(at('09:03:00'))
    client = makeClient(time)
    hook = makeHook(time)
    client.me.mockResolvedValue(meOf(U1, { tracking: { screenshotsPer10Min: 2, trackWindowTitles: true } }))
    const tr = await boot()
    await tr.startTimer(P1, null)
    client.me.mockResolvedValue(meOf(U1, { tracking: { screenshotsPer10Min: 2, blurScreenshots: true } }))
    await workUntil('09:16:00') // refresh at 09:13, mid-block
    expect(sampleCalls.filter((s) => s.at > at('09:13:00')).every((s) => !s.includeTitle)).toBe(true)
    expect(sampleCalls.filter((s) => s.at < at('09:13:00')).every((s) => s.includeTitle)).toBe(true)
    // The 09:14:30 and 09:15:30 shots of the same block are blurred.
    expect(encodeCalls.filter((c) => c.at > at('09:13:00')).map((c) => c.blur)).toEqual([true, true])
  })
})

describe('Tracker: sync events', () => {
  it('a refused entry and its adoption are applied together, never the stop in between', async () => {
    const tr = await boot()
    // A deletion on the web cut [09:10, 09:20) out of the entry: it ends at 09:10, its tail runs from 09:20.
    const tail: EntryDto = { id: E9, projectId: P1, taskId: null, startedAt: iso('09:20:00'), endedAt: null, source: 'desktop', workDay: DAY }
    client.upsertEntry.mockRejectedValue(new QuartApiError(503, 'unavailable'))
    await tr.startTimer(P1, null)
    await workUntil('09:21:00')
    client.upsertEntry.mockImplementation(async (id, body) => ({ ...body, id, workDay: DAY, endedAt: iso('09:10:00') }))
    client.running.mockResolvedValue({ entry: tail })
    await workUntil('09:28:00') // the next retry is answered "closed"

    // entry_reconciled stops the timer, running_adopted adopts the tail: one change for the tracker.
    expect(tr.view().timer).toMatchObject({ status: 'running', entryId: E9 })
    expect(hook.start).toHaveBeenCalledTimes(1)
    expect(hook.stop).not.toHaveBeenCalled()
    expect(hook.active).toBe(true)
    expect(tr.view().notices.map((n) => [n.kind, n.text])).toEqual([
      ['dropped', "Le serveur ne l'a pas acceptée et elle ne sera pas renvoyée. Vérifiez votre feuille de temps sur le web."],
    ])
  })

  it('the other-device notice says this timer stopped only when it ran here', async () => {
    // First sign-in while the person's timer already runs on another computer: nothing ran here.
    const elsewhere: EntryDto = { id: E9, projectId: P1, taskId: null, startedAt: iso('08:30:00'), endedAt: null, source: 'desktop', workDay: DAY }
    client.entries.set(E9, elsewhere)
    const tr = await boot()
    expect(tr.view().timer.status).toBe('stopped')
    expect(tr.view().notices.map((n) => [n.kind, n.text])).toEqual([
      ['other_device', "Votre temps est suivi sur un autre appareil. Ce poste n'enregistre rien tant que vous n'y démarrez pas le minuteur."],
    ])
    await tr.setLocale('en')
    expect(tr.view().notices[0]!.text).toBe('Your time is being tracked on another device. This computer records nothing unless you start the timer here.')
    await tr.setLocale('fr')

    // This timer ran, then another device started one: it stopped here.
    client.entries.delete(E9)
    await tr.startTimer(P1, null)
    await work(MIN)
    const mine = (tr.view().timer as { entryId: string }).entryId
    client.entries.set(mine, { ...client.entries.get(mine)!, endedAt: iso('09:01:00') })
    client.entries.set(E9, { ...elsewhere, startedAt: iso('09:01:00') })
    power.emit('suspend')
    power.emit('resume') // a reconcile, as after a wake-up
    await tr.settled()
    expect(tr.view().timer.status).toBe('stopped')
    expect(tr.view().notices.map((n) => [n.kind, n.text])).toEqual([
      ['other_device', "Votre temps est suivi sur un autre appareil, ce minuteur s'est donc arrêté."],
    ])
  })

  it('taken over while nobody was here: the stop goes out at the idle start, not at the takeover', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:01:00')
    await until('09:06:00')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
    // Sara walked to the office PC and started there at 09:30, which closed this entry at 09:30.
    await until('09:35:00')
    client.entries.set(e1, { ...client.entries.get(e1)!, endedAt: iso('09:30:00') })
    client.entries.set(E9, { id: E9, projectId: P1, taskId: null, startedAt: iso('09:30:00'), endedAt: null, source: 'desktop', workDay: DAY })
    power.emit('suspend')
    power.emit('resume') // any reconcile
    await tr.settled()
    expect(upserts().filter((u) => u.id === e1).map((u) => u.endedAt)).toEqual([null, iso('09:01:00')])
    expect(tr.view()).toMatchObject({ timer: { status: 'stopped' }, idlePrompt: null, lastStoppedAt: iso('09:01:00') })
    expect(tr.view().notices.map((n) => [n.kind, n.text])).toEqual([
      ['other_device', "Votre temps est suivi sur un autre appareil, ce minuteur s'est donc arrêté."],
    ])
    expect(hook.active).toBe(false)
  })

  it('a timer started on another device stops this one within a minute, the idle prompt open or not', async () => {
    const office = (start: string): EntryDto => ({ id: E9, projectId: P2, taskId: null, startedAt: iso(start), endedAt: null, source: 'desktop', workDay: DAY })
    const takeOver = (entryId: string, start: string) => {
      client.entries.set(entryId, { ...client.entries.get(entryId)!, endedAt: iso(start) })
      client.entries.set(E9, office(start))
    }
    const tr = await boot()
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:02:10')
    takeOver(e1, '09:02:10')
    const runningCalls = client.running.mock.calls.length
    await workUntil('09:03:05') // the minute tick at 09:03
    expect(client.running.mock.calls.length).toBeGreaterThan(runningCalls)
    expect(tr.view().timer.status).toBe('stopped')
    expect(tr.view().notices.map((n) => n.kind)).toEqual(['other_device'])
    expect(hook.active).toBe(false)
    // No reconcile while stopped: one GET a minute only while a timer runs here.
    const stoppedCalls = client.running.mock.calls.length
    await until('09:10:00')
    expect(client.running.mock.calls.length).toBe(stoppedCalls)

    // With the idle prompt open: it closes as discarded, the stop at its start.
    client.entries.delete(E9)
    await tr.startTimer(P1, null)
    const e2 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:11:00')
    await until('09:17:00')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:11:00') })
    takeOver(e2, '09:17:00')
    await until('09:18:30')
    expect(tr.view()).toMatchObject({ timer: { status: 'stopped' }, idlePrompt: null })
    expect(upserts().filter((u) => u.id === e2).map((u) => u.endedAt)).toEqual([null, iso('09:11:00')])
  })

  for (const how of ['stop', 'discard_stop'] as const) {
    it(`a ${how} while a refused entry and its adoption are applied stops the adopted tail, never leaves it running`, async () => {
      const tr = await boot()
      // A deletion on the web cut [09:10, 09:20) out of the entry: it ends at 09:10, its tail runs from 09:20.
      const tail: EntryDto = { id: E9, projectId: P1, taskId: null, startedAt: iso('09:20:00'), endedAt: null, source: 'desktop', workDay: DAY }
      client.upsertEntry.mockRejectedValue(new QuartApiError(503, 'unavailable'))
      await tr.startTimer(P1, null)
      await workUntil('09:01:00')
      await until('09:21:00')
      expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
      client.upsertEntry.mockImplementation(async (id, body) =>
        id === E9 ? client.serverUpsert(id, body) : { ...body, id, workDay: DAY, endedAt: iso('09:10:00') },
      )
      client.running.mockResolvedValue({ entry: tail })
      // Hold the timer between the two events: its transient "stopped" is being saved.
      let release!: () => void
      const held = new Promise<void>((r) => {
        release = r
      })
      let inBetween = false
      holdWrite = async (path, text) => {
        if (!path.includes('timer.json') || inBetween || !text.includes('"stopped"')) return
        inBetween = true
        await held
      }
      power.emit('suspend')
      power.emit('resume') // the queued start goes out now, and is answered "closed"
      await vi.waitFor(() => expect(inBetween).toBe(true))
      const pressed = how === 'stop' ? tr.stop() : tr.resolveIdle('discard_stop')
      release()
      await pressed
      await tr.settled()
      expect(tr.view()).toMatchObject({ timer: { status: 'stopped' }, idlePrompt: null })
      // The tail stops at once: the idle span is not billed.
      expect(upserts().filter((u) => u.id === E9).map((u) => u.endedAt)).toEqual([iso('09:20:01')])
      expect(hook.active).toBe(false)
    })
  }

  it('"discard and continue" goes through the start rules: no new entry while the company turns read-only', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:01:00')
    await until('09:06:00')
    expect(tr.view().idlePrompt).toEqual({ idleSince: iso('09:01:00') })
    // The company turns read-only; its stop (of the open prompt, at idleSince) is being written.
    client.me.mockResolvedValue(meOf(U1, { status: 'read_only' }))
    let release!: () => void
    const held = new Promise<void>((r) => {
      release = r
    })
    let writing = false
    holdWrite = async (path, text) => {
      if (!path.includes('outbox.json') || writing || !text.includes(iso('09:01:00'))) return
      writing = true
      await held
    }
    power.emit('suspend')
    power.emit('resume')
    await vi.waitFor(() => expect(writing).toBe(true))
    const answered = tr.resolveIdle('discard_continue')
    release()
    await answered
    await tr.settled()
    expect(tr.view().timer.status).toBe('stopped')
    expect([...upserts(), ...(await queuedEntries())].filter((u) => u.id !== e1)).toEqual([])
    expect(tr.view().notices.map((n) => n.kind)).toContain('company_read_only')
  })

  it('company_read_only event stops the timer and shows a notice', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    client.uploadBlocks.mockRejectedValue(new QuartApiError(403, 'company_read_only'))
    await workUntil('09:10:30')

    const view = tr.view()
    expect(view.timer.status).toBe('stopped')
    expect(hook.active).toBe(false)
    expect(view.notices).toEqual([
      {
        id: expect.any(String),
        kind: 'company_read_only',
        title: 'Entreprise en lecture seule',
        text: expect.stringContaining('en pause'),
      },
    ])
    // The stop still goes out while read-only.
    expect(upserts().at(-1)).toMatchObject({ id: e1, endedAt: expect.stringMatching(/^2026-11-09T09:10:0/) })

    await tr.startTimer(P1, null)
    await tr.settled()
    expect(tr.view().timer.status).toBe('stopped')
    expect(upserts().filter((u) => u.endedAt === null)).toHaveLength(1)
  })

  it('a 401 signs out, stops tracking and keeps the queue', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:01:00')
    client.upsertEntry.mockRejectedValue(new QuartApiError(401, 'unauthorized'))
    client.uploadBlocks.mockRejectedValue(new QuartApiError(401, 'unauthorized'))
    await tr.switchTo(P2, null)
    await tr.settled()

    const view = tr.view()
    expect(view.signedIn).toBe(false)
    expect(view.user).toBeNull()
    expect(view.timer.status).toBe('stopped')
    expect(view.notices.map((n) => n.kind)).toEqual(['signed_out'])
    expect(view.pending).toBeGreaterThan(0)
    expect(tokens.value).toBeNull()
    expect(hook.active).toBe(false)
    expect(time.active()).toBe(0)
  })
})

describe('Tracker: screenshot deletion', () => {
  const shot = (over: Partial<ScreenshotDto> = {}): ScreenshotDto => ({
    id: S1,
    blockStart: iso('09:10:00'),
    takenAt: iso('09:15:00'),
    blurred: false,
    thumbUrl: 'https://store.test/t',
    deletable: true,
    ...over,
  })

  it('deleteScreenshot applies the new running entry id', async () => {
    const tr = await boot()
    client.listScreenshots.mockResolvedValue([shot()])
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:29:30')
    await until('09:31:00') // a quiet minute and a half: the 09:20 block still waits
    expect(lastBlocks().has(iso('09:20:00'))).toBe(false)
    expect(tr.view().lastShot?.id).toBe(S1)
    const head: EntryDto = { id: e1, projectId: P1, taskId: null, startedAt: iso('09:00:00'), endedAt: iso('09:10:00'), source: 'desktop', workDay: DAY }
    const tail: EntryDto = { id: E9, projectId: P1, taskId: null, startedAt: iso('09:20:00'), endedAt: null, source: 'desktop', workDay: DAY }
    client.deleteScreenshot.mockImplementation(async () => {
      // Like the server: the slot [09:10, 09:20) is cut out, E1 ends at 09:10, E9 runs from 09:20.
      client.entries.set(e1, head)
      client.entries.set(E9, tail)
      return { removedSeconds: 600, entries: [head, tail], deletedEntryIds: [], runningEntryId: E9 }
    })
    const upsertsBefore = client.upsertEntry.mock.calls.length
    const blockCallsBefore = client.blockCalls.length
    // A repair by the engine fetches the old entry as stored (the minute's reconcile doesn't, here).
    const getEntryCalls = client.getEntry.mock.calls.length

    expect(await tr.deleteScreenshot(S1)).toEqual({ ok: true })
    expect(client.deleteScreenshot).toHaveBeenCalledWith(S1)
    expect(tr.view().timer).toEqual({ status: 'running', entryId: E9, projectId: P1, taskId: null, startedAt: iso('09:20:00') })

    await workUntil('09:32:00')
    await tr.stop()
    await tr.settled()
    // The block that waited goes to the new entry the first time: nothing for the engine to repair.
    const sent20 = client.blockCalls.flatMap((c) => c.blocks).filter((b) => b.blockStart === iso('09:20:00'))
    expect(sent20).toEqual([expect.objectContaining({ entryId: E9, trackedSeconds: 600 })])
    expect(client.getEntry).toHaveBeenCalledTimes(getEntryCalls)
    expect(upserts().at(-1)).toMatchObject({ id: E9, startedAt: iso('09:20:00'), endedAt: iso('09:32:00') })
    // Nothing more was sent for the old entry or the deleted slot.
    expect(upserts().slice(upsertsBefore).filter((u) => u.id === e1)).toEqual([])
    const blocksAfter = client.blockCalls.slice(blockCallsBefore).flatMap((c) => c.blocks)
    expect(blocksAfter.filter((b) => b.entryId === e1 || b.blockStart === iso('09:10:00'))).toEqual([])
  })

  it('deleteScreenshot drains the outbox first and needs a connection', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.switchTo(P2, null)
    await tr.settled()
    expect(tr.view().online).toBe(false)
    expect(await tr.deleteScreenshot(S1)).toEqual({ ok: false, error: FR_OFFLINE, code: 'offline' })
    expect(client.deleteScreenshot).not.toHaveBeenCalled()

    // Online, but the queue can't drain (the server keeps failing): try again later.
    client.upsertEntry.mockRejectedValue(new QuartApiError(503, 'unavailable'))
    const r = await tr.deleteScreenshot(S1)
    expect(r.ok).toBe(false)
    expect(r).toMatchObject({ ok: false, code: 'sync_pending', error: 'Synchronisation en cours. Réessayez dans un instant.' })
    expect(client.deleteScreenshot).not.toHaveBeenCalled()

    // Drained: the DELETE goes out; a network failure there is the offline error too.
    client.upsertEntry.mockImplementation(client.serverUpsert)
    client.deleteScreenshot.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.setLocale('en')
    expect(await tr.deleteScreenshot(S1)).toEqual({ ok: false, error: 'You need to be online to delete a screenshot.', code: 'offline' })
    expect(tr.view().pending).toBe(0)
    expect(client.deleteScreenshot).toHaveBeenCalledTimes(1)
  })
})

describe('Tracker: accounts', () => {
  it('a launch whose saved token is refused still syncs after signing in again', async () => {
    const first = await boot()
    first.dispose() // quit; the token stays saved
    client.me.mockRejectedValue(new QuartApiError(401, 'unauthorized'))
    // The launch reconcile is a round trip: the 401 sign-out is over before the launch pumps.
    client.running.mockImplementationOnce(() => new Promise((r) => setTimeout(() => r({ entry: null }), 50)))
    const tr = new Tracker(deps())
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    await tr.settled()
    expect(tr.view()).toMatchObject({ signedIn: false })
    expect(tr.view().notices.map((n) => n.kind)).toEqual(['signed_out'])

    client.me.mockResolvedValue(meOf())
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.startTimer(P1, null)
    await work(MIN)
    await tr.stop()
    await tr.settled()
    expect(upserts().map((u) => u.endedAt)).toEqual([null, iso('09:01:00')])
    expect(tr.view().pending).toBe(0)
  })

  it('start or switch during the sign-out drain is refused with a translated notice', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:01:00')
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    client.upsertEntry.mockImplementation(async (id, body) => {
      await gate
      return client.serverUpsert(id, body)
    })
    const out = tr.signOut()
    // The drain is sending the stop and waits for the answer.
    await vi.waitFor(() => expect(client.upsertEntry.mock.calls.some(([, b]) => b.endedAt !== null)).toBe(true))
    await tr.startTimer(P2, null)
    await tr.switchTo(P2, null)
    expect(tr.view().notices.map((n) => [n.kind, n.text])).toContainEqual([
      'account_busy',
      'Une connexion ou une déconnexion est en cours. Le minuteur pourra démarrer ensuite.',
    ])
    release()
    await out
    await tr.settled()
    expect(tr.view()).toMatchObject({ signedIn: false, timer: { status: 'stopped' } })
    expect(upserts().filter((u) => u.endedAt === null)).toHaveLength(1)
    expect((await queuedEntries()).filter((u) => u.endedAt === null)).toEqual([])
  })

  it('two sign-ins at the same time run once', async () => {
    const tr = await boot({ signedOut: true })
    const [a, b] = await Promise.all([signInAs(tr, 'sara@demo.quart'), signInAs(tr, 'sara@demo.quart')])
    expect(a).toEqual({ ok: true })
    expect(b).toEqual({ ok: true })
    expect(clerk.getToken).toHaveBeenCalledTimes(1)
    expect(client.deviceExchange).toHaveBeenCalledTimes(1)
    expect(tr.view().signedIn).toBe(true)
  })

  it('sign-out stops the timer first and keeps the queue; the same person resumes it', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:02:00')
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    client.uploadBlocks.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.signOut()
    await tr.settled()
    expect(tokens.value).toBeNull()
    expect(tr.view()).toMatchObject({ signedIn: false, user: null, timer: { status: 'stopped' } })
    const queued = JSON.parse(await readFile(join(dir, 'outbox.json'), 'utf8')) as { ops: Array<{ kind: string; body?: EntryUpsert }> }
    expect(queued.ops.some((o) => o.kind === 'entry' && o.body?.endedAt === iso('09:02:00'))).toBe(true)

    client.upsertEntry.mockImplementation(client.serverUpsert)
    client.uploadBlocks.mockImplementation(async (blocks) => ({ accepted: blocks.length, rejected: [] }))
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    expect(tr.view().pending).toBe(0)
    expect(client.upsertEntry.mock.calls.some(([, b]) => b.endedAt === iso('09:02:00'))).toBe(true)
  })

  it('signing in as another person moves the old outbox aside', async () => {
    allowedLogs = [/previous queue was moved/]
    const tr = await boot()
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.startTimer(P1, null)
    await workUntil('09:01:00')
    await tr.signOut()
    await tr.settled()

    client.upsertEntry.mockImplementation(client.serverUpsert)
    client.me.mockResolvedValue(meOf(U2))
    const sentBefore = client.upsertEntry.mock.calls.length
    expect(await signInAs(tr, 'noa@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    const files = await readdir(dir)
    const moved = files.filter((f) => f.startsWith(`outbox.prev-${U1}-`) && f.endsWith('.json'))
    expect(moved).toHaveLength(1)
    const old = JSON.parse(await readFile(join(dir, moved[0]!), 'utf8')) as { ops: unknown[] }
    expect(old.ops.length).toBeGreaterThanOrEqual(2)
    expect(tr.view()).toMatchObject({ signedIn: true, user: { name: 'Noa' }, pending: 0, timer: { status: 'stopped' } })
    // Nothing of Sara's queue was sent under Noa's session.
    expect(client.upsertEntry).toHaveBeenCalledTimes(sentBefore)
  })

  it('the language picked in the app is the person’s: it never passes to the next person', async () => {
    allowedLogs = [/previous queue was moved/]
    const tr = await boot()
    expect(tr.view().locale).toBe('fr')
    await tr.setLocale('en')
    expect(tr.view().locale).toBe('en')
    // Signed out, the sign-in screen keeps Sara's choice; Noa's sign-in doesn't.
    await tr.signOut()
    expect(tr.view().locale).toBe('en')
    client.me.mockResolvedValue(meOf(U2))
    expect(await signInAs(tr, 'noa@demo.quart')).toEqual({ ok: true })
    expect(tr.view().locale).toBe('fr')

    // A choice made on the sign-in screen is for the sign-in that follows, and then stays that person's.
    await tr.signOut()
    await tr.setLocale('en')
    expect(tr.view().locale).toBe('en')
    client.me.mockResolvedValue(meOf(U1))
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    expect(tr.view().locale).toBe('en')
    await tr.settled()
    tr.dispose()
    const again = new Tracker(deps())
    trackers.push(again)
    time.settle = () => again.settled()
    await again.start()
    expect(again.view().locale).toBe('en')
    await again.signOut()
    client.me.mockResolvedValue(meOf(U2))
    expect(await signInAs(again, 'noa@demo.quart')).toEqual({ ok: true })
    expect(again.view().locale).toBe('fr')
  })

  it('a language saved by an older app, with nobody known to have chosen it, is not applied', async () => {
    const first = await boot()
    await first.settled()
    first.dispose()
    const file = join(dir, 'session.json')
    const cached = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    delete cached['localeFor']
    cached['locale'] = 'en'
    await writeFile(file, JSON.stringify(cached))
    const tr = new Tracker(deps())
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    expect(tr.view().locale).toBe('fr')
  })

  describe('answers to a finished session (session epoch)', () => {
    const gate = <T,>() => {
      let open!: (v: T) => void
      const p = new Promise<T>((r) => {
        open = r
      })
      return { p, open }
    }
    const summaryOf = (worked: number): OwnSummary => ({ today: { workDay: DAY, workedSeconds: worked, activity: 0.5 }, week: { workedSeconds: worked } })
    const sarasShot: ScreenshotDto = {
      id: S1,
      blockStart: iso('09:00:00'),
      takenAt: iso('09:05:00'),
      blurred: false,
      thumbUrl: 'https://store.test/sara',
      deletable: true,
    }

    it("Sara's late me, summary and screenshot list never reach Noa's session", async () => {
      allowedLogs = [/previous queue was moved/]
      const tr = await boot()
      await tr.startTimer(P1, null)
      await work(MIN)
      const lateMe = gate<MeResponse>()
      const lateSummary = gate<OwnSummary>()
      client.me.mockImplementationOnce(() => lateMe.p)
      client.ownSummary.mockImplementationOnce(() => lateSummary.p)
      power.emit('suspend')
      power.emit('resume') // refreshes `me`: in flight
      const summaries = client.ownSummary.mock.calls.length
      await tr.stop() // fetches the summary after the stop: in flight
      await vi.waitFor(() => expect(client.ownSummary.mock.calls.length).toBe(summaries + 1))
      await tr.signOut()

      client.me.mockResolvedValue(meOf(U2))
      client.ownSummary.mockResolvedValue(summaryOf(1200))
      expect(await signInAs(tr, 'noa@demo.quart')).toEqual({ ok: true })
      await vi.waitFor(() => expect(tr.view().today.workedSeconds).toBe(1200))
      // Sara's answers land now, under Noa.
      client.listScreenshots.mockResolvedValue([sarasShot])
      lateMe.open({ ...meOf(U1), company: { ...meOf(U1).company, name: 'Sara Co' } })
      lateSummary.open(summaryOf(9999))
      await tr.settled()
      expect(tr.view()).toMatchObject({ user: { name: 'Noa' }, company: { name: 'Demo' }, lastShot: null })
      expect(tr.view().today.workedSeconds).toBe(1200)
    })

    it("a late 401 for the previous token neither signs the next session out nor deletes its token", async () => {
      const tr = await boot()
      await tr.startTimer(P1, null)
      await work(MIN)
      const late = gate<void>()
      client.heartbeat.mockImplementationOnce(async () => {
        await late.p
        throw new QuartApiError(401, 'unauthorized')
      })
      const minute = time.fire(MIN) // the heartbeat is in flight
      await vi.waitFor(() => expect(client.heartbeat).toHaveBeenCalled())
      await tr.signOut()
      expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
      late.open()
      await minute
      await tr.settled()
      expect(tr.view().signedIn).toBe(true)
      expect(tokens.value).toBe('tok-sara@demo.quart')
      expect(tr.view().notices.map((n) => n.kind)).not.toContain('signed_out')
    })

    it("the previous person's timer never writes over the next person's timer.json", async () => {
      allowedLogs = [/previous queue was moved/]
      const tr = await boot()
      const late = gate<{ entry: EntryDto | null }>()
      client.running.mockImplementationOnce(() => late.p)
      power.emit('suspend')
      power.emit('resume') // Sara's reconcile: in flight
      await vi.waitFor(() => expect(client.running).toHaveBeenCalled())
      await tr.signOut()
      client.me.mockResolvedValue(meOf(U2))
      expect(await signInAs(tr, 'noa@demo.quart')).toEqual({ ok: true })
      await tr.startTimer(P1, null)
      // Sara's answer: her timer runs on another computer.
      late.open({ entry: { id: E9, projectId: P1, taskId: null, startedAt: iso('08:00:00'), endedAt: null, source: 'extension', workDay: DAY } })
      await tr.settled()
      expect(JSON.parse(await readFile(join(dir, 'timer.json'), 'utf8'))).toMatchObject({ status: 'running', projectId: P1 })
      expect(tr.view().timer.status).toBe('running')
      expect(tr.view().notices).toEqual([])
    })
  })

  it("another person's sign-in sets the queue aside, and its owner's next sign-in sends it", async () => {
    allowedLogs = [/previous queue was moved/]
    const tr = await boot()
    const offline = async (): Promise<never> => {
      throw new QuartNetworkError('offline')
    }
    client.upsertEntry.mockImplementation(offline)
    client.uploadBlocks.mockImplementation(offline)
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:12:00')
    await tr.signOut()
    // The sign-in screen says how many changes are kept on this computer.
    expect(tr.view()).toMatchObject({ signedIn: false })
    expect(tr.view().pending).toBeGreaterThanOrEqual(3)

    // Noa signs in, online: none of Sara's changes go out under Noa's token.
    client.upsertEntry.mockImplementation(client.serverUpsert)
    client.uploadBlocks.mockImplementation(async (blocks) => {
      client.blockCalls.push({ at: time.now, blocks })
      return { accepted: blocks.length, rejected: [] }
    })
    client.me.mockResolvedValue(meOf(U2))
    expect(await signInAs(tr, 'noa@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    expect(tr.view()).toMatchObject({ user: { name: 'Noa' }, pending: 0 })
    expect(client.entries.has(e1)).toBe(false)
    expect(client.blockCalls.flatMap((c) => c.blocks).filter((b) => b.entryId === e1)).toEqual([])
    expect((await readdir(dir)).filter((f) => f.startsWith(`outbox.prev-${U1}-`))).toHaveLength(1)
    await tr.signOut()

    // Sara signs in again on this computer: her queue goes out first, under her token.
    client.me.mockResolvedValue(meOf(U1))
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    expect(client.entries.get(e1)).toMatchObject({ startedAt: iso('09:00:00'), endedAt: iso('09:12:00') })
    expect([...lastBlocks().values()].filter((b) => b.entryId === e1).map((b) => b.blockStart)).toEqual([
      iso('09:00:00'),
      iso('09:10:00'),
    ])
    expect(tr.view()).toMatchObject({ user: { name: 'Sara' }, pending: 0, timer: { status: 'stopped' } })
    expect((await readdir(dir)).filter((f) => f.startsWith('outbox.prev-'))).toEqual([])
  })

  it('a set-aside that fails half-way leaves a working outbox: the queue is intact and both people can sign in', async () => {
    allowedLogs = [/previous queue was moved/, /^Sign-in failed/]
    const tr = await boot()
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.startTimer(P1, null)
    const e1 = (tr.view().timer as { entryId: string }).entryId
    await workUntil('09:02:00')
    await tr.signOut()
    const kept = tr.view().pending
    expect(kept).toBeGreaterThan(0)

    // Noa's sign-in can't set Sara's queue aside: the disk is full.
    client.upsertEntry.mockImplementation(client.serverUpsert)
    client.me.mockResolvedValue(meOf(U2))
    holdWrite = (path) => {
      if (path.includes('outbox.prev-')) throw new Error('disk full')
    }
    expect(await signInAs(tr, 'noa@demo.quart')).toMatchObject({ ok: false, code: 'generic' })
    holdWrite = null
    expect(tr.view()).toMatchObject({ signedIn: false, pending: kept })
    expect(client.entries.has(e1)).toBe(false) // nothing of Sara's went out under Noa's token

    // Sara can still sign in, and her queue goes out.
    client.me.mockResolvedValue(meOf(U1))
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    expect(client.entries.get(e1)).toMatchObject({ endedAt: iso('09:02:00') })
    expect(tr.view().pending).toBe(0)

    // The other half: the set-aside file is written, but outbox.json can't be removed (locked).
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.startTimer(P1, null)
    await work(MIN)
    await tr.signOut()
    client.upsertEntry.mockImplementation(client.serverUpsert)
    client.me.mockResolvedValue(meOf(U2))
    lockedFile = 'outbox.json'
    expect(await signInAs(tr, 'noa@demo.quart')).toMatchObject({ ok: false })
    lockedFile = null
    expect(tr.view()).toMatchObject({ signedIn: false })
    expect(tr.view().pending).toBeGreaterThan(0)
    // Noa tries again: it works, and Sara's changes wait for her (once each, from two set-aside copies).
    expect(await signInAs(tr, 'noa@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    expect(tr.view()).toMatchObject({ user: { name: 'Noa' }, pending: 0 })
    await tr.signOut()
    client.me.mockResolvedValue(meOf(U1))
    const sent = client.upsertEntry.mock.calls.length
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    expect(tr.view().pending).toBe(0)
    expect(client.upsertEntry.mock.calls.length - sent).toBe(2) // the start and the stop, once
    expect((await readdir(dir)).filter((f) => f.startsWith('outbox.prev-'))).toEqual([])
  })

  it('a queue set aside for another server stays aside', async () => {
    allowedLogs = [/previous queue was moved/, /set aside for another server/]
    const tr = await boot()
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.startTimer(P1, null)
    await work(MIN)
    await tr.signOut()
    client.upsertEntry.mockImplementation(client.serverUpsert)
    client.me.mockResolvedValue(meOf(U2))
    expect(await signInAs(tr, 'noa@demo.quart')).toEqual({ ok: true })
    await tr.signOut()
    // Changed while nothing was waiting for this server any more.
    expect(await tr.setServerUrl('https://other.example.com')).toEqual({ ok: true })
    client.me.mockResolvedValue(meOf(U1))
    const sent = client.upsertEntry.mock.calls.length
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    expect(client.upsertEntry.mock.calls.length).toBe(sent)
    expect((await readdir(dir)).filter((f) => f.startsWith(`outbox.prev-${U1}-`))).toHaveLength(1)
  })

  it('a failed sign-in returns a translated error', async () => {
    const tr = await boot({ signedOut: true })
    client.deviceExchange.mockRejectedValue(new QuartApiError(401, 'unauthorized'))
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({
      ok: false,
      error: "The sign-in couldn't be confirmed. Try again.",
      code: 'unauthorized',
    })
    client.deviceExchange.mockRejectedValue(new QuartNetworkError('offline'))
    const r = await signInAs(tr, 'sara@demo.quart')
    expect(r.ok).toBe(false)
    expect(tr.view().signedIn).toBe(false)
    expect(tokens.value).toBeNull()
  })
})

describe('Tracker: loops and view', () => {
  it('sync every 5 s and right after enqueue; heartbeat every 60 s while running only', async () => {
    const tr = await boot()
    await until('09:03:00')
    expect(client.heartbeat).not.toHaveBeenCalled()
    await tr.startTimer(P1, null)
    await tr.settled() // no time passes: sent right after the enqueue, not by the 5-second loop
    expect(client.upsertEntry).toHaveBeenCalledTimes(1)
    await workUntil('09:06:00')
    expect(client.heartbeat).toHaveBeenCalledTimes(3)
    await tr.stop()
    await until('09:10:00')
    expect(client.heartbeat).toHaveBeenCalledTimes(3)

    // A failed send is retried by the 5-second loop.
    client.upsertEntry.mockRejectedValueOnce(new QuartApiError(503, 'unavailable'))
    await tr.startTimer(P1, null)
    await tr.settled()
    expect(tr.view().pending).toBe(1)
    await time.advance(5 * SEC)
    expect(tr.view().pending).toBe(0)
  })

  it('today and week come from the summary, activity from local input', async () => {
    const tr = await boot()
    expect(tr.view().today.workedSeconds).toBe(3600)
    expect(tr.view().week.workedSeconds).toBe(7200)
    expect(tr.view().today.activity).toBeNull()
    await tr.startTimer(P1, null)
    await workUntil('09:01:00') // input every second
    await until('09:02:00') // then a minute without
    expect(tr.view().today.activity).toBeCloseTo(0.5, 1)
    const views: unknown[] = []
    const off = tr.onView((v) => views.push(v))
    await until('09:03:01')
    off()
    expect(views.length).toBeGreaterThan(0)
  })

  it('today and this week never go backwards on a switch or a stop', async () => {
    // Like the server: an hour before today, plus every entry up to now.
    const worked = () =>
      3600 +
      [...client.entries.values()].reduce(
        (s, e) => s + Math.floor(((e.endedAt ? Date.parse(e.endedAt) : time.now) - Date.parse(e.startedAt)) / 1000),
        0,
      )
    const summary = (): OwnSummary => ({ today: { workDay: DAY, workedSeconds: worked(), activity: 0.5 }, week: { workedSeconds: 3600 + worked() } })
    client.ownSummary.mockImplementation(async () => summary())
    const tr = await boot()
    await tr.startTimer(P1, null)
    await workUntil('09:01:30') // the minute's summary came at 09:01:00
    expect(tr.view().today.workedSeconds).toBe(3600 + 90)
    // A switch is a new entry, but the timer never stopped.
    let release!: () => void
    let gate = new Promise<void>((r) => {
      release = r
    })
    client.ownSummary.mockImplementationOnce(async () => {
      await gate
      return summary()
    })
    await tr.switchTo(P2, null)
    expect(tr.view().today.workedSeconds).toBe(3600 + 90)
    expect(tr.view().week.workedSeconds).toBe(7200 + 90)
    time.now += 10 * SEC
    expect(tr.view().today.workedSeconds).toBe(3600 + 100)
    release()
    await tr.settled()
    expect(tr.view().today.workedSeconds).toBe(3600 + 100)

    // Stopped: the time since the last summary stays until a new summary has it.
    gate = new Promise<void>((r) => {
      release = r
    })
    client.ownSummary.mockImplementationOnce(async () => {
      await gate
      return summary()
    })
    const before = client.ownSummary.mock.calls.length
    await tr.stop()
    await vi.waitFor(() => expect(client.ownSummary.mock.calls.length).toBe(before + 1)) // fetched after the stop
    time.now += 5 * SEC
    expect(tr.view().today.workedSeconds).toBe(3600 + 100)
    expect(tr.view().week.workedSeconds).toBe(7200 + 100)
    release()
    await tr.settled()
    expect(tr.view().today.workedSeconds).toBe(3600 + 100)
    expect(tr.view().week.workedSeconds).toBe(7200 + 100)
  })

  it('capture failure shows a translated notice', async () => {
    const tr = await boot()
    allowedLogs = [/^Screen capture failed/]
    capturer.captureAll.mockResolvedValueOnce({ displays: [], images: new Map() })
    await tr.startTimer(P1, null)
    await workUntil('09:05:10')
    expect(encode).not.toHaveBeenCalled()
    expect(tr.view().notices).toEqual([
      { id: expect.any(String), kind: 'capture_failed', title: 'Capture manquée', text: expect.stringContaining('écran') },
    ])
  })

  it('notices follow the locale and can be dismissed', async () => {
    const tr = await boot()
    allowedLogs = [/^Screen capture failed/]
    capturer.captureAll.mockResolvedValueOnce({ displays: [], images: new Map() })
    await tr.startTimer(P1, null)
    await workUntil('09:05:10')
    expect(tr.view().user?.locale).toBe('fr')
    await tr.setLocale('en')
    const [n] = tr.view().notices
    expect(tr.view().user?.locale).toBe('en')
    expect(n?.text).toMatch(/screen/i)
    await tr.dismissNotice(n!.id)
    expect(tr.view().notices).toEqual([])
  })

  it('the bridge handlers map every command onto the tracker', async () => {
    const tr = await boot()
    const bridge = trackerBridge(tr)
    await bridge.start(P1, null)
    expect(tr.view().timer.status).toBe('running')
    await bridge.stop()
    expect((await bridge.getView()).timer.status).toBe('stopped')
  })
})

describe('Tracker: macOS permissions', () => {
  const GRANTED = { screen: 'granted', input: true } as const
  let macDirs = 0
  const bootMac = async (initial: { screen: string; input: boolean | 'n/a' }) => {
    tokens.value = null
    const state = { perms: initial as { screen: string; input: boolean | 'n/a' } }
    const openExternal = vi.fn(async (_url: string) => undefined)
    const base = deps()
    const tr = new Tracker({
      ...base,
      dataDir: join(dir, `mac${++macDirs}`),
      platform: 'macos',
      checkMacPermissions: () => state.perms as never,
      openExternal,
    })
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    return { tr, state, openExternal }
  }

  it('n/a on Windows: nothing changes, the timer starts without a notice', async () => {
    const check = vi.fn(() => ({ screen: 'n/a', input: 'n/a' }) as never)
    const tr = new Tracker({ ...deps(), checkMacPermissions: check })
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    await signInAs(tr, 'sara@demo.quart')
    await tr.settled()
    await tr.startTimer(P1, null)
    expect(tr.view().timer.status).toBe('running')
    expect(tr.view().notices).toEqual([])
  })

  it('without the dep at all (the Windows default) the timer just starts', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    expect(tr.view().timer.status).toBe('running')
    expect(tr.view().notices).toEqual([])
  })

  it('not granted on mac blocks start with a notice that opens the right pane', async () => {
    const { tr, openExternal } = await bootMac({ screen: 'denied', input: true })
    await tr.startTimer(P1, null)
    expect(tr.view().timer.status).toBe('stopped')
    expect(hook.start).not.toHaveBeenCalled()
    const [n] = tr.view().notices
    expect(n).toMatchObject({ kind: 'mac_permissions', action: 'Ouvrir les réglages' })
    expect(n!.text).toMatch(/enregistrement de l.écran/i)
    await tr.runNoticeAction(n!.id)
    expect(openExternal).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    await tr.setLocale('en')
    expect(tr.view().notices[0]).toMatchObject({ action: 'Open settings' })
  })

  it('points at Accessibility when only input is missing, and names both when both are', async () => {
    const a = await bootMac({ screen: 'granted', input: false })
    await a.tr.startTimer(P1, null)
    await a.tr.runNoticeAction('mac_permissions')
    expect(a.openExternal).toHaveBeenCalledWith('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
    const b = await bootMac({ screen: 'not-determined', input: false })
    await b.tr.startTimer(P1, null)
    expect(b.tr.view().notices[0]!.text).toMatch(/accessibilité/i)
    expect(b.tr.view().notices[0]!.text).toMatch(/écran/i)
  })

  it('granted on mac allows start', async () => {
    const { tr } = await bootMac(GRANTED)
    await tr.startTimer(P1, null)
    expect(tr.view().timer.status).toBe('running')
    expect(tr.view().notices).toEqual([])
  })

  it('re-checks when the app regains focus or the machine resumes, clearing the notice', async () => {
    const { tr, state } = await bootMac({ screen: 'denied', input: false })
    await tr.startTimer(P1, null)
    expect(tr.view().notices).toHaveLength(1)
    state.perms = { screen: 'granted', input: true }
    tr.recheckPermissions()
    expect(tr.view().notices).toEqual([])
    await tr.startTimer(P1, null)
    expect(tr.view().timer.status).toBe('running')
  })

  it('also re-checks when the machine resumes from sleep', async () => {
    const { tr, state } = await bootMac({ screen: 'denied', input: true })
    await tr.startTimer(P1, null)
    expect(tr.view().notices).toHaveLength(1)
    state.perms = GRANTED
    power.emit('resume')
    expect(tr.view().notices).toEqual([])
  })

  it('does not add a notice by re-checking when the person never tried to start', async () => {
    const { tr } = await bootMac({ screen: 'denied', input: false })
    tr.recheckPermissions()
    expect(tr.view().notices).toEqual([])
  })
})

describe('Tracker: what the window and the tray show', () => {
  const DEFAULT_URL = 'http://localhost:3000'

  it('setServerUrl refuses non-https remote hosts and refuses while signed in', async () => {
    const server = new ServerSetting(DEFAULT_URL)
    const make = () => {
      const tr = new Tracker({ ...deps(), server })
      trackers.push(tr)
      time.settle = () => tr.settled()
      return tr
    }
    const tr = make()
    await tr.start()
    expect(tr.view()).toMatchObject({ serverUrl: DEFAULT_URL, defaultServerUrl: DEFAULT_URL })

    expect(await tr.setServerUrl('http://quart.example.com')).toMatchObject({ ok: false, code: 'invalid_url' })
    expect(await tr.setServerUrl('ftp://quart.example.com')).toMatchObject({ ok: false, code: 'invalid_url' })
    expect(server.url).toBe(DEFAULT_URL)

    expect(await tr.setServerUrl(' https://Quart.Example.com/ ')).toEqual({ ok: true })
    expect(server.url).toBe('https://quart.example.com')
    expect(tr.view()).toMatchObject({ serverUrl: 'https://quart.example.com', defaultServerUrl: DEFAULT_URL })
    // Kept next to the outbox, and read back at the next launch.
    expect(JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'))).toEqual({ version: 1, serverUrl: 'https://quart.example.com' })
    tr.dispose()
    server.set(null)
    const again = make()
    await again.start()
    expect(server.url).toBe('https://quart.example.com')

    expect(await signInAs(again, 'sara@demo.quart')).toEqual({ ok: true })
    expect(await again.setServerUrl('https://other.example.com')).toMatchObject({ ok: false, code: 'signed_in' })
    expect(await again.setServerUrl(null)).toMatchObject({ ok: false, code: 'signed_in' })
    expect(server.url).toBe('https://quart.example.com')

    await again.signOut()
    expect(await again.setServerUrl(null)).toEqual({ ok: true })
    expect(again.view().serverUrl).toBe(DEFAULT_URL)
    expect(JSON.parse(await readFile(join(dir, 'config.json'), 'utf8'))).toEqual({ version: 1, serverUrl: null })
  })

  it('the view carries the language, platform, session, sync time, last stop and last selection', async () => {
    const tr = await boot()
    expect(tr.view()).toMatchObject({
      locale: 'fr',
      platform: 'windows',
      persistentSession: true,
      lastSelection: null,
      lastStoppedAt: null,
      lastStopByStatus: false,
      lastEmail: 'sara@demo.quart',
      sellerContact: 'contact@quart.app',
      lastShotDisplays: null,
      company: { name: 'Demo', status: 'active' },
      lastSyncAt: iso('09:00:00'),
    })
    await tr.startTimer(P1, K1)
    expect(tr.view().lastSelection).toEqual({ projectId: P1, taskId: K1 })
    await work(MIN)
    await tr.switchTo(P2, null)
    expect(tr.view().lastSelection).toEqual({ projectId: P2, taskId: null })
    await work(MIN)
    await tr.stop()
    await tr.settled()
    expect(tr.view()).toMatchObject({ lastStoppedAt: iso('09:02:00'), lastStopByStatus: false, pending: 0, lastSyncAt: iso('09:02:00') })

    // Each answer from the server with nothing waiting moves the sync time (the minute's summary).
    await until('09:05:00')
    expect(tr.view().lastSyncAt).toBe(iso('09:05:00'))
    // With changes stuck in the queue, it stays where it was.
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.startTimer(P1, null)
    await work(2 * MIN)
    expect(tr.view().pending).toBeGreaterThan(0)
    expect(tr.view().lastSyncAt).toBe(iso('09:05:00'))

    // The last stop and selection survive a restart; signed out, the e-mail stays for the form.
    await tr.stop()
    await tr.signOut()
    expect(tr.view()).toMatchObject({ signedIn: false, user: null, lastEmail: 'sara@demo.quart', lastSyncAt: null })
    await tr.settled()
    tr.dispose()
    const again = new Tracker(deps())
    trackers.push(again)
    time.settle = () => again.settled()
    await again.start()
    expect(again.view()).toMatchObject({ lastSelection: { projectId: P1, taskId: null }, lastStoppedAt: iso('09:07:00') })
  })

  it('the sync time moves as soon as a send empties the queue, not at the next minute', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    await work(MIN + 30 * SEC)
    await tr.stop()
    await tr.settled()
    expect(tr.view()).toMatchObject({ pending: 0, lastSyncAt: iso('09:01:30') })
  })

  it('a session the OS cannot encrypt is reported', async () => {
    const tr = new Tracker({ ...deps(), tokens: Object.assign(tokens, { persistent: false }) })
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    expect(tr.view().persistentSession).toBe(false)
  })

  it('a stop caused by the company status says so', async () => {
    const tr = await boot()
    await tr.startTimer(P1, null)
    client.uploadBlocks.mockRejectedValue(new QuartApiError(403, 'company_read_only'))
    await workUntil('09:10:30')
    expect(tr.view()).toMatchObject({ timer: { status: 'stopped' }, lastStopByStatus: true })
    expect(tr.view().lastStoppedAt).toMatch(/^2026-11-09T09:10:/)
  })

  it('a suspended company has its own notice, blocks start, and clears on reactivation', async () => {
    client.me.mockResolvedValue(meOf(U1, { status: 'suspended' }))
    const tr = await boot()
    const view = tr.view()
    expect(view.company?.status).toBe('suspended')
    expect(view.notices).toEqual([
      {
        id: 'company_suspended',
        kind: 'company_suspended',
        title: 'Compte suspendu',
        text: 'Le compte de votre entreprise est suspendu. Pour toute question, écrivez à contact@quart.app.',
      },
    ])
    await tr.startTimer(P1, null)
    expect(tr.view().timer.status).toBe('stopped')
    expect(client.upsertEntry).not.toHaveBeenCalled()
    expect(tr.view().notices.map((n) => n.kind)).toEqual(['company_suspended'])
    // A state, not a message: it can't be dismissed.
    await tr.dismissNotice('company_suspended')
    expect(tr.view().notices.map((n) => n.kind)).toEqual(['company_suspended'])
    await tr.setLocale('en')
    expect(tr.view().notices[0]).toMatchObject({
      title: 'Account suspended',
      text: "Your company's account is suspended. For any question, write to contact@quart.app.",
    })

    // Read-only instead of suspended: the notice follows; then active again: it goes.
    client.me.mockResolvedValue(meOf(U1, { status: 'read_only' }))
    await time.advance(10 * MIN)
    expect(tr.view().notices.map((n) => n.kind)).toEqual(['company_read_only'])
    client.me.mockResolvedValue(meOf())
    await time.advance(10 * MIN)
    expect(tr.view().notices).toEqual([])
    await tr.startTimer(P1, null)
    expect(tr.view().timer.status).toBe('running')
  })

  it('read-only notices cannot be dismissed either', async () => {
    client.me.mockResolvedValue(meOf(U1, { status: 'read_only' }))
    const tr = await boot()
    await tr.dismissNotice('company_read_only')
    expect(tr.view().notices.map((n) => n.kind)).toEqual(['company_read_only'])
  })

  it('sign-in errors carry a code: suspended, unconfirmed, offline', async () => {
    const tr = await boot({ signedOut: true })
    client.deviceExchange.mockRejectedValueOnce(new QuartApiError(403, 'company_suspended'))
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({
      ok: false,
      code: 'suspended',
      error: "Your company's account is suspended. For any question, write to contact@quart.app.",
    })
    // Refused twice: once, then again after the sign-in started over.
    client.deviceExchange.mockRejectedValueOnce(new QuartApiError(401, 'unauthorized'))
    client.deviceExchange.mockRejectedValueOnce(new QuartApiError(401, 'unauthorized'))
    expect(await signInAs(tr, 'sara@demo.quart')).toMatchObject({ ok: false, code: 'unauthorized' })
    client.deviceExchange.mockRejectedValueOnce(new QuartNetworkError('offline'))
    expect(await signInAs(tr, 'sara@demo.quart')).toMatchObject({
      ok: false,
      code: 'offline',
      error: "Can't reach the Quart server. Check your connection and try again.",
    })
    expect(tr.view().signedIn).toBe(false)
  })

  it('the seller contact comes from the build', async () => {
    const tr = new Tracker({ ...deps(), sellerContact: 'ventes@quart.tn' })
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    client.deviceExchange.mockRejectedValueOnce(new QuartApiError(403, 'company_suspended'))
    expect(await signInAs(tr, 'sara@demo.quart')).toMatchObject({ error: expect.stringContaining('ventes@quart.tn') })
    expect(tr.view().sellerContact).toBe('ventes@quart.tn')
  })

  it('shotThumb fetches the thumbnail of a known screenshot as a data: URL, once', async () => {
    const fetchImage = vi.fn(async (_url: string) => ({ contentType: 'image/webp', bytes: new Uint8Array([1, 2, 3]) }))
    client.listScreenshots.mockResolvedValue([
      {
        id: S1,
        blockStart: iso('08:50:00'),
        takenAt: iso('08:55:00'),
        blurred: false,
        thumbUrl: 'https://store.test/thumb?sig=1',
        deletable: true,
      },
    ])
    const tr = new Tracker({ ...deps(), fetchImage })
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    expect(await tr.shotThumb(S1)).toBeNull() // signed out: nothing
    await signInAs(tr, 'sara@demo.quart')
    await tr.settled()
    expect(await tr.shotThumb(S1)).toBe('data:image/webp;base64,AQID')
    expect(await tr.shotThumb(S1)).toBe('data:image/webp;base64,AQID')
    expect(fetchImage).toHaveBeenCalledTimes(1)
    expect(fetchImage).toHaveBeenCalledWith('https://store.test/thumb?sig=1')
    expect(await tr.shotThumb(E9)).toBeNull()

    // Anything but an image is refused.
    fetchImage.mockResolvedValueOnce({ contentType: 'text/html', bytes: new Uint8Array([60]) })
    client.listScreenshots.mockResolvedValue([
      { id: E9, blockStart: iso('08:40:00'), takenAt: iso('08:45:00'), blurred: false, thumbUrl: 'https://store.test/x', deletable: true },
    ])
    await time.advance(MIN)
    expect(await tr.shotThumb(E9)).toBeNull()
  })

  it('openWebDashboard opens the server in the browser', async () => {
    const openExternal = vi.fn(async (_url: string) => undefined)
    const server = new ServerSetting('https://quart.example.com')
    const tr = new Tracker({ ...deps(), openExternal, server })
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    await tr.openWebDashboard()
    expect(openExternal).toHaveBeenCalledWith('https://quart.example.com/')
  })

  it('the bridge maps the window controls to the window, the rest to the tracker', async () => {
    const tr = await boot()
    const windowControl = vi.fn(async () => undefined)
    const bridge = trackerBridge(tr, { windowControl })
    await bridge.windowControl('minimize')
    expect(windowControl).toHaveBeenCalledWith('minimize')
    expect(await bridge.setServerUrl('https://a.example.com')).toMatchObject({ ok: false, code: 'signed_in' })
  })
})

describe('Tracker: later fixes', () => {
  const DEFAULT_URL = 'http://localhost:3000'
  const FR_CHANGES_WAITING =
    "Des modifications attendent encore d'être envoyées à ce serveur. Reconnectez-vous pour les envoyer avant de changer d'adresse."

  it('setServerUrl is refused while changes for this server are still queued', async () => {
    const server = new ServerSetting(DEFAULT_URL)
    const tr = new Tracker({ ...deps(), server })
    trackers.push(tr)
    time.settle = () => tr.settled()
    await tr.start()
    expect(await signInAs(tr, 'sara@demo.quart')).toEqual({ ok: true })
    await tr.settled()
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.startTimer(P1, null)
    await work(MIN)
    await tr.signOut()
    expect(tr.view()).toMatchObject({ signedIn: false })
    expect(tr.view().pending).toBeGreaterThan(0)

    // Another server would get (and acknowledge) changes made for this one.
    expect(await tr.setServerUrl('https://staging.example.com')).toEqual({
      ok: false,
      code: 'changes_waiting',
      error: FR_CHANGES_WAITING,
    })
    expect(server.url).toBe(DEFAULT_URL)
    // The same address again is no change.
    expect(await tr.setServerUrl('http://localhost:3000/')).toEqual({ ok: true })
    expect(await tr.setServerUrl(null)).toEqual({ ok: true })
    expect(server.url).toBe(DEFAULT_URL)
  })

  it('setServerUrl is refused while a sign-in is still in flight', async () => {
    const tr = await boot({ signedOut: true })
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    // The Clerk sign-in is still open (the person is typing in its window).
    clerk.getToken.mockImplementationOnce(async () => {
      await gate
      return `clerk:${clerkAs}`
    })
    const signingIn = signInAs(tr, 'sara@demo.quart')
    await vi.waitFor(() => expect(clerk.getToken).toHaveBeenCalled())
    expect(await tr.setServerUrl('https://x.example')).toMatchObject({ ok: false, code: 'signed_in' })
    release()
    expect(await signingIn).toEqual({ ok: true })
  })

  for (const status of ['read_only', 'suspended'] as const) {
    it(`a cached ${status} company stops a running timer at launch, offline`, async () => {
      const tr = await boot()
      await tr.startTimer(P1, null)
      await work(MIN)
      await tr.settled()
      tr.dispose()

      // The status changed while this computer was away; only the cached `me` says so.
      const file = join(dir, 'session.json')
      const cached = JSON.parse(await readFile(file, 'utf8')) as { me: MeResponse }
      cached.me.company.status = status
      await writeFile(file, JSON.stringify(cached))
      const offline = async (): Promise<never> => {
        throw new QuartNetworkError('offline')
      }
      for (const fn of [client.me, client.running, client.upsertEntry, client.ownSummary, client.heartbeat, client.uploadBlocks]) {
        fn.mockImplementation(offline as never)
      }
      const again = new Tracker(deps())
      trackers.push(again)
      time.settle = () => again.settled()
      await again.start()
      await again.settled()

      expect(again.view()).toMatchObject({ signedIn: true, online: false, timer: { status: 'stopped' }, lastStopByStatus: true })
      expect(again.view().notices.map((n) => n.kind)).toEqual([status === 'suspended' ? 'company_suspended' : 'company_read_only'])
      expect(hook.active).toBe(false)
      await again.startTimer(P1, null)
      expect(again.view().timer.status).toBe('stopped')
    })
  }

  it('the last screenshot says how many screens it holds, from when this device took it', async () => {
    const tr = await boot()
    capturer.captureAll.mockResolvedValueOnce({
      displays: [
        { id: '1', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
        { id: '2', bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
      ],
      images: new Map([
        ['1', Buffer.from('a')],
        ['2', Buffer.from('b')],
      ]),
    })
    await tr.startTimer(P1, null)
    await workUntil('09:06:00')
    const req = client.shotCalls[0]?.req
    expect(req).toBeDefined()
    const dto: ScreenshotDto = {
      id: req!.screenshotId,
      blockStart: req!.blockStart,
      takenAt: req!.takenAt,
      blurred: false,
      thumbUrl: 'https://store.test/t',
      deletable: false,
    }
    client.listScreenshots.mockResolvedValue([dto])
    await work(MIN)
    expect(tr.view()).toMatchObject({ lastShot: { id: dto.id }, lastShotDisplays: 2 })

    // One this device didn't take (another computer, or before a restart): unknown.
    client.listScreenshots.mockResolvedValue([{ ...dto, id: E9, takenAt: iso('09:06:30') }])
    await work(MIN)
    expect(tr.view()).toMatchObject({ lastShot: { id: E9 }, lastShotDisplays: null })
  })
})
