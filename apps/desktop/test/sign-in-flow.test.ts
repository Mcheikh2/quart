/**
 * The desktop's sign-in (Plan 3C, spec §4.2): the tracker gets a Clerk session token from its
 * `ClerkTokenSource` (the sign-in window in 6b, a fake here), trades it at
 * `POST /api/v1/auth/device-exchange` for a Quart device key, and branches on the exchange's
 * error code.
 */
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceExchangeRequest, DeviceLoginResponse, EntryDto, MeResponse } from '@quart/shared'
import { QuartApiError, QuartNetworkError } from '../src/main/api/errors'
import { SignInCancelled, type ClerkTokenSource } from '../src/main/auth/clerk-token-source'
import { ServerSetting } from '../src/main/config/server-setting'
import { Tracker, type TrackerDeps } from '../src/main/tracker'

const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const P1 = '44444444-4444-4444-8444-444444444444'
const DAY = '2026-11-17'
const NOW = Date.parse(`${DAY}T15:00:00.000Z`)
const SERVER = 'http://127.0.0.1:3200'
const DEVICE_KEY = 'device-key-43-characters-long-base64url-xyz'

const me = (status: MeResponse['company']['status'] = 'active'): MeResponse => ({
  user: { id: U1, name: 'Sara', email: 'sara@demo.quart', locale: 'en' },
  membership: { id: 'm1', role: 'employee' },
  company: {
    id: 'c1',
    name: 'Medina Digital',
    timezone: 'Africa/Tunis',
    status,
    tracking: { screenshotsPer10Min: 0, blurScreenshots: true, idleMinutes: 5, trackWindowTitles: false, trackFullUrls: false },
  },
  projects: [{ id: P1, name: 'Clients', tasks: [] }],
})

/** A Clerk sign-in that hands out `clerk-token-1`, `clerk-token-2`, … */
function fakeSource() {
  let n = 0
  const source = {
    getToken: vi.fn(async (): Promise<string> => `clerk-token-${++n}`),
    signOut: vi.fn(async (): Promise<void> => undefined),
  }
  return source satisfies ClerkTokenSource
}

function fakeClient() {
  const entries = new Map<string, EntryDto>()
  return {
    entries,
    deviceExchange: vi.fn(async (_req: DeviceExchangeRequest): Promise<DeviceLoginResponse> => ({ token: DEVICE_KEY, me: me() })),
    me: vi.fn(async () => me()),
    ownSummary: vi.fn(async () => ({ today: { workDay: DAY, workedSeconds: 0, activity: null }, week: { workedSeconds: 0 } })),
    listScreenshots: vi.fn(async () => []),
    deleteScreenshot: vi.fn(async () => {
      throw new QuartApiError(404, 'not_found')
    }),
    heartbeat: vi.fn(async () => undefined),
    upsertEntry: vi.fn(async (id: string, body: Omit<EntryDto, 'id' | 'workDay'>) => {
      const dto = { ...body, id, workDay: DAY }
      entries.set(id, dto)
      return dto
    }),
    getEntry: vi.fn(async (id: string) => {
      const e = entries.get(id)
      if (!e) throw new QuartApiError(404, 'not_found')
      return e
    }),
    running: vi.fn(async () => ({ entry: [...entries.values()].find((e) => e.endedAt === null) ?? null })),
    uploadBlocks: vi.fn(async (blocks: unknown[]) => ({ accepted: blocks.length, rejected: [] })),
    requestScreenshotUpload: vi.fn(async () => {
      throw new Error('no screenshots in these tests')
    }),
    putObject: vi.fn(async () => undefined),
    registerScreenshot: vi.fn(async () => {
      throw new Error('no screenshots in these tests')
    }),
  }
}

let dir: string
let source: ReturnType<typeof fakeSource>
let client: ReturnType<typeof fakeClient>
let tokens: { value: string | null; load(): Promise<string | null>; save(t: string): Promise<void>; clear(): Promise<void> }
let logs: string[]
let allowedLogs: RegExp[]
let timers: Array<{ ms: number; fn: () => unknown; on: boolean }>
let openExternal: ReturnType<typeof vi.fn>
let trackers: Tracker[]
let consoleSpies: Array<ReturnType<typeof vi.spyOn>>
let ids = 0

const deps = (over: Partial<TrackerDeps> = {}): TrackerDeps => ({
  dataDir: dir,
  clock: { now: () => new Date(NOW) },
  // Loops and time-outs fire only when a test says so (`fire`).
  scheduleEvery: (ms, fn) => {
    const t = { ms, fn, on: true }
    timers.push(t)
    return () => {
      t.on = false
    }
  },
  rand: () => 0.5,
  newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
  powerMonitor: new EventEmitter(),
  client: client as never,
  tokens,
  tokenSource: source,
  inputHook: { start: () => undefined, stop: () => undefined },
  sampler: { sample: async () => ({ app: 'Code', title: null }) },
  capturer: { captureAll: async () => ({ displays: [], images: new Map() }) },
  encode: async () => {
    throw new Error('no screenshots in these tests')
  },
  platform: 'windows',
  deviceName: 'PC-SARA',
  systemLocale: 'en',
  server: new ServerSetting(SERVER),
  openExternal,
  customServer: true,
  log: (message) => void logs.push(message),
  ...over,
})

async function boot(over: Partial<TrackerDeps> = {}): Promise<Tracker> {
  const tr = new Tracker(deps(over))
  trackers.push(tr)
  await tr.start()
  await tr.settled()
  return tr
}

/** Runs the callbacks of every live timer of `ms` (a time-out reached). */
async function fire(ms: number): Promise<void> {
  for (const t of timers.filter((x) => x.on && x.ms === ms)) await t.fn()
}

/** Every file the tracker wrote, as text. */
async function writtenText(): Promise<string> {
  const names = await readdir(dir)
  const texts = await Promise.all(names.map((n) => readFile(join(dir, n), 'utf8').catch(() => '')))
  return texts.join('\n')
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quart-sign-in-'))
  source = fakeSource()
  client = fakeClient()
  let value: string | null = null
  tokens = {
    get value() {
      return value
    },
    set value(v) {
      value = v
    },
    load: async () => value,
    save: vi.fn(async (t: string) => {
      value = t
    }),
    clear: vi.fn(async () => {
      value = null
    }),
  }
  logs = []
  allowedLogs = []
  timers = []
  openExternal = vi.fn(async () => undefined)
  trackers = []
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level))
})

afterEach(async () => {
  for (const tr of trackers) {
    await tr.settled()
    tr.dispose()
  }
  await rm(dir, { recursive: true, force: true })
  const unexpected = logs.filter((m) => !allowedLogs.some((r) => r.test(m)))
  expect(unexpected).toEqual([])
  // No Clerk token ever reaches a log line, the tracker's or the console's.
  const printed = [...logs, ...consoleSpies.flatMap((s) => s.mock.calls.flat().map((a) => String(a)))]
  expect(printed.filter((line) => line.includes('clerk-token'))).toEqual([])
  for (const s of consoleSpies) s.mockRestore()
})

describe('sign-in: a Clerk token traded for a device key', () => {
  it('signIn gets a token, exchanges it, stores the device key', async () => {
    const tr = await boot()
    expect(await tr.signIn()).toEqual({ ok: true })
    await tr.settled()

    expect(source.getToken).toHaveBeenCalledTimes(1)
    expect(client.deviceExchange).toHaveBeenCalledTimes(1)
    expect(client.deviceExchange).toHaveBeenCalledWith({ clerkToken: 'clerk-token-1', deviceName: 'PC-SARA', platform: 'windows' })
    expect(tokens.save).toHaveBeenCalledWith(DEVICE_KEY)
    expect(tokens.value).toBe(DEVICE_KEY)
    expect(tr.view()).toMatchObject({ signedIn: true, user: { email: 'sara@demo.quart' }, company: { name: 'Medina Digital' } })
    // The Clerk token is used once: never kept, on disk or anywhere the tracker writes.
    expect(await writtenText()).not.toContain('clerk-token')
    expect(source.signOut).not.toHaveBeenCalled()

    // The device key alone works from here: a start syncs under it.
    await tr.startTimer(P1, null)
    await tr.settled()
    expect([...client.entries.values()]).toHaveLength(1)
  })

  it('two sign-ins at the same time run one Clerk sign-in', async () => {
    const tr = await boot()
    const [a, b] = await Promise.all([tr.signIn(), tr.signIn()])
    expect(a).toEqual({ ok: true })
    expect(b).toEqual({ ok: true })
    expect(source.getToken).toHaveBeenCalledTimes(1)
    expect(client.deviceExchange).toHaveBeenCalledTimes(1)
  })

  it('closing the sign-in is no error: nothing is exchanged, nothing is said', async () => {
    const tr = await boot()
    source.getToken.mockRejectedValueOnce(new SignInCancelled())
    expect(await tr.signIn()).toEqual({ ok: false, code: 'cancelled', error: '' })
    expect(client.deviceExchange).not.toHaveBeenCalled()
    expect(tr.view()).toMatchObject({ signedIn: false, notices: [] })
  })

  it('a token source that fails is a generic error, logged without any token', async () => {
    allowedLogs = [/^Sign-in failed: no Clerk token \(Error: the window crashed\)$/]
    const tr = await boot()
    source.getToken.mockRejectedValueOnce(new Error('the window crashed'))
    expect(await tr.signIn()).toEqual({ ok: false, code: 'generic', error: 'Something went wrong. Try again.' })
    expect(client.deviceExchange).not.toHaveBeenCalled()
  })
})

describe('sign-in: each exchange error code has its state', () => {
  const refuse = (status: number, code: string) => new QuartApiError(status, code)

  it('unauthorized starts the Clerk sign-in again, once, with a fresh token', async () => {
    const tr = await boot()
    client.deviceExchange.mockRejectedValueOnce(refuse(401, 'unauthorized'))
    expect(await tr.signIn()).toEqual({ ok: true })
    expect(source.getToken).toHaveBeenCalledTimes(2)
    expect(client.deviceExchange.mock.calls.map(([r]) => r.clerkToken)).toEqual(['clerk-token-1', 'clerk-token-2'])
    expect(source.signOut).not.toHaveBeenCalled()
  })

  it('unauthorized twice ends the attempt with a message and ends the Clerk session', async () => {
    const tr = await boot()
    client.deviceExchange.mockRejectedValue(refuse(401, 'unauthorized'))
    expect(await tr.signIn()).toEqual({ ok: false, code: 'unauthorized', error: "The sign-in couldn't be confirmed. Try again." })
    expect(source.getToken).toHaveBeenCalledTimes(2)
    expect(client.deviceExchange).toHaveBeenCalledTimes(2)
    expect(source.signOut).toHaveBeenCalledTimes(1)
  })

  it('a 401 from the exchange does not run the key-revoked path', async () => {
    // Sara's changes wait on this computer from an earlier session.
    const tr = await boot()
    expect(await tr.signIn()).toEqual({ ok: true })
    client.upsertEntry.mockRejectedValue(new QuartNetworkError('offline'))
    await tr.startTimer(P1, null)
    await tr.stop()
    await tr.signOut()
    await tr.settled()
    const pending = tr.view().pending
    expect(pending).toBeGreaterThan(0)
    vi.mocked(tokens.clear).mockClear()
    const outboxBefore = await readFile(join(dir, 'outbox.json'), 'utf8')

    for (const code of ['unauthorized', 'account_incomplete', 'account_deactivated', 'seller_account']) {
      client.deviceExchange.mockRejectedValue(refuse(401, code))
      expect(await tr.signIn()).toMatchObject({ ok: false, code })
      await tr.settled()
      // No "session ended by the server" notice, no token deleted, the queue untouched.
      expect(tr.view().notices.map((n) => n.kind)).not.toContain('signed_out')
      expect(tokens.clear).not.toHaveBeenCalled()
      expect(tr.view()).toMatchObject({ signedIn: false, pending })
      expect(await readFile(join(dir, 'outbox.json'), 'utf8')).toBe(outboxBefore)
    }

    // The next sign-in works as usual, and the queue goes out under the new key.
    client.deviceExchange.mockResolvedValue({ token: DEVICE_KEY, me: me() })
    client.upsertEntry.mockImplementation(async (id, body) => {
      const dto = { ...body, id, workDay: DAY }
      client.entries.set(id, dto)
      return dto
    })
    expect(await tr.signIn()).toEqual({ ok: true })
    await tr.settled()
    expect(tr.view()).toMatchObject({ signedIn: true, pending: 0 })
  })

  it('account_incomplete: finish creating the company on the web, with a button that opens /finish', async () => {
    const tr = await boot()
    client.deviceExchange.mockRejectedValueOnce(refuse(401, 'account_incomplete'))
    const r = await tr.signIn()
    expect(r).toMatchObject({ ok: false, code: 'account_incomplete' })
    expect(source.getToken).toHaveBeenCalledTimes(1)
    // Clerk's session ends, so the next sign-in can use another account.
    expect(source.signOut).toHaveBeenCalledTimes(1)
    const notice = tr.view().notices.find((n) => n.kind === 'account_incomplete')
    expect(notice).toEqual({
      id: 'account_incomplete',
      kind: 'account_incomplete',
      title: 'Finish creating your company',
      text: "This account isn't part of a company yet. Finish signing up on the web, or accept your invitation there, then log in here again.",
      action: 'Finish on the web',
    })
    await tr.runNoticeAction('account_incomplete')
    expect(openExternal).toHaveBeenCalledWith(`${SERVER}/finish`)

    // In French too.
    await tr.setLocale('fr')
    expect(tr.view().notices.find((n) => n.kind === 'account_incomplete')).toMatchObject({
      title: 'Terminer la création de votre entreprise',
      action: 'Terminer sur le web',
    })

    // A new attempt clears it, and a successful one leaves no trace of it.
    expect(await tr.signIn()).toEqual({ ok: true })
    expect(tr.view().notices.map((n) => n.kind)).not.toContain('account_incomplete')
  })

  it('/finish opens on the server the app talks to, under its path', async () => {
    const tr = await boot({ server: new ServerSetting('https://quart.example.com/app/') })
    client.deviceExchange.mockRejectedValueOnce(refuse(401, 'account_incomplete'))
    await tr.signIn()
    await tr.runNoticeAction('account_incomplete')
    expect(openExternal).toHaveBeenCalledWith('https://quart.example.com/app/finish')
  })

  it('account_deactivated and seller_account say so, and end the Clerk session', async () => {
    const tr = await boot()
    client.deviceExchange.mockRejectedValueOnce(refuse(401, 'account_deactivated'))
    expect(await tr.signIn()).toEqual({
      ok: false,
      code: 'account_deactivated',
      error: 'This account has been deactivated. Ask your administrator.',
    })
    client.deviceExchange.mockRejectedValueOnce(refuse(401, 'seller_account'))
    expect(await tr.signIn()).toEqual({
      ok: false,
      code: 'seller_account',
      error: "A seller account doesn't track time. Log in with a company account.",
    })
    expect(source.signOut).toHaveBeenCalledTimes(2)
    expect(tr.view().signedIn).toBe(false)
  })

  it('exchange 403 company_suspended shows the suspended state', async () => {
    const tr = await boot({ sellerContact: 'ventes@quart.tn' })
    client.deviceExchange.mockRejectedValueOnce(refuse(403, 'company_suspended'))
    expect(await tr.signIn()).toEqual({
      ok: false,
      code: 'suspended',
      error: "Your company's account is suspended. For any question, write to ventes@quart.tn.",
    })
    expect(source.signOut).toHaveBeenCalledTimes(1)
    expect(tokens.value).toBeNull()
    expect(tr.view()).toMatchObject({ signedIn: false, sellerContact: 'ventes@quart.tn' })
    await tr.setLocale('fr')
    client.deviceExchange.mockRejectedValueOnce(refuse(403, 'company_suspended'))
    expect(await tr.signIn()).toMatchObject({
      code: 'suspended',
      error: 'Le compte de votre entreprise est suspendu. Pour toute question, écrivez à ventes@quart.tn.',
    })
  })

  it('clerk_unavailable: try again shortly; the Clerk session is kept', async () => {
    const tr = await boot()
    client.deviceExchange.mockRejectedValueOnce(refuse(503, 'clerk_unavailable'))
    expect(await tr.signIn()).toEqual({
      ok: false,
      code: 'clerk_unavailable',
      error: "The sign-in service isn't answering. Try again in a moment.",
    })
    expect(source.signOut).not.toHaveBeenCalled()
  })

  it('clerk_unavailable retry asks for a new token', async () => {
    const tr = await boot()
    client.deviceExchange.mockRejectedValueOnce(refuse(503, 'clerk_unavailable'))
    expect(await tr.signIn()).toMatchObject({ ok: false, code: 'clerk_unavailable' })
    expect(await tr.signIn()).toEqual({ ok: true })
    expect(source.getToken).toHaveBeenCalledTimes(2)
    expect(client.deviceExchange.mock.calls.map(([r]) => r.clerkToken)).toEqual(['clerk-token-1', 'clerk-token-2'])
  })

  it('validation and internal are a generic error, logged by code only', async () => {
    allowedLogs = [/^Sign-in failed: QuartApiError: Quart API error 422: validation$/, /^Sign-in failed: QuartApiError: Quart API error 500: internal$/]
    const tr = await boot()
    for (const [status, code] of [
      [422, 'validation'],
      [500, 'internal'],
    ] as const) {
      client.deviceExchange.mockRejectedValueOnce(refuse(status, code))
      expect(await tr.signIn()).toEqual({ ok: false, code: 'generic', error: 'Something went wrong. Try again.' })
    }
    expect(source.signOut).not.toHaveBeenCalled()
    expect(logs).toHaveLength(2)
  })

  it('Quart out of reach is the offline message; a retry takes a fresh token', async () => {
    const tr = await boot()
    client.deviceExchange.mockRejectedValueOnce(new QuartNetworkError('offline'))
    expect(await tr.signIn()).toEqual({
      ok: false,
      code: 'offline',
      error: "Can't reach the Quart server. Check your connection and try again.",
    })
    expect(tr.view().online).toBe(false)
    expect(await tr.signIn()).toEqual({ ok: true })
    expect(client.deviceExchange.mock.calls.map(([r]) => r.clerkToken)).toEqual(['clerk-token-1', 'clerk-token-2'])
  })

  it('an answer without a device key is a generic error, and nothing is stored', async () => {
    allowedLogs = [/^Sign-in failed: the exchange answered without a device key$/]
    const tr = await boot()
    client.deviceExchange.mockResolvedValueOnce({ token: '', me: me() })
    expect(await tr.signIn()).toMatchObject({ ok: false, code: 'generic' })
    expect(tokens.save).not.toHaveBeenCalled()
    expect(tr.view().signedIn).toBe(false)
  })
})

describe('sign-out: Clerk, then the device key', () => {
  it('sign-out signs out of Clerk and revokes the device key', async () => {
    const tr = await boot()
    expect(await tr.signIn()).toEqual({ ok: true })
    await tr.settled()
    await tr.signOut()
    expect(source.signOut).toHaveBeenCalledTimes(1)
    expect(tokens.clear).toHaveBeenCalled()
    expect(tokens.value).toBeNull()
    expect(tr.view()).toMatchObject({ signedIn: false, user: null })
  })

  it('a failing Clerk sign-out still revokes the device key', async () => {
    allowedLogs = [/^Could not sign out of Clerk \(Error: Clerk is down\)$/]
    const tr = await boot()
    expect(await tr.signIn()).toEqual({ ok: true })
    source.signOut.mockRejectedValueOnce(new Error('Clerk is down'))
    await tr.signOut()
    expect(tokens.value).toBeNull()
    expect(tr.view().signedIn).toBe(false)
    expect(logs).toEqual(['Could not sign out of Clerk (Error: Clerk is down)'])
  })

  it('a Clerk sign-out that never answers does not hold the device sign-out', async () => {
    const tr = await boot()
    expect(await tr.signIn()).toEqual({ ok: true })
    source.signOut.mockImplementationOnce(() => new Promise<void>(() => undefined))
    let done = false
    const out = tr.signOut().then(() => {
      done = true
    })
    // The device key is gone and the window shows the sign-in while Clerk is still silent.
    await vi.waitFor(() => expect(tokens.value).toBeNull())
    expect(tr.view().signedIn).toBe(false)
    expect(done).toBe(false)
    // Its wait is bounded.
    await fire(3000)
    await out
    expect(done).toBe(true)
  })
})

describe('the server address outside development builds', () => {
  it('a packaged-style build has one fixed server: no change, and a saved one is ignored', async () => {
    const first = await boot({ customServer: true })
    expect(await first.setServerUrl('https://other.example.com')).toEqual({ ok: true })
    await first.settled()
    first.dispose()

    const server = new ServerSetting(SERVER)
    const tr = await boot({ customServer: false, server })
    expect(server.url).toBe(SERVER)
    expect(tr.view()).toMatchObject({ serverUrl: SERVER, defaultServerUrl: SERVER })
    expect(await tr.setServerUrl('https://other.example.com')).toMatchObject({ ok: false, code: 'generic' })
    expect(server.url).toBe(SERVER)
  })
})
