import { describe, expect, it, vi } from 'vitest'
import { QuartApiError, QuartNetworkError, QuartValidationError } from '../src/main/api/errors'
import { QuartClient } from '../src/main/api/client'

const ID = '11111111-1111-4111-8111-111111111111'
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function make(fetchImpl: typeof fetch, token: string | null = 'tok') {
  return new QuartClient({ baseUrl: 'https://q.test/', fetch: fetchImpl, getToken: () => token })
}

describe('QuartClient', () => {
  it('sends bearer token and parses JSON', async () => {
    const f = vi.fn(async () => json({ entry: null }))
    const res = await make(f as unknown as typeof fetch).running()
    expect(res).toEqual({ entry: null })
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://q.test/api/v1/entries/running')
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok')
  })

  it('reads the server address on every request, so a new one applies at once', async () => {
    const f = vi.fn(async () => json({ entry: null }))
    let base = 'https://one.test'
    const c = new QuartClient({ baseUrl: () => base, fetch: f as unknown as typeof fetch, getToken: () => null })
    await c.running()
    base = 'https://two.test/quart/'
    await c.running()
    const urls = f.mock.calls.map((x) => (x as unknown as [string])[0])
    expect(urls).toEqual(['https://one.test/api/v1/entries/running', 'https://two.test/quart/api/v1/entries/running'])
  })

  it('uses the right paths and methods', async () => {
    const f = vi.fn(async () => json([]))
    const c = make(f as unknown as typeof fetch)
    await c.ownSummary()
    await c.getEntry(ID)
    await c.listScreenshots('2026-11-08')
    await c.deleteScreenshot(ID)
    const calls = f.mock.calls.map((x) => {
      const [u, i] = x as unknown as [string, RequestInit]
      return `${i.method} ${u}`
    })
    expect(calls).toEqual([
      'GET https://q.test/api/v1/me/summary',
      `GET https://q.test/api/v1/entries/${ID}`,
      'GET https://q.test/api/v1/screenshots?day=2026-11-08',
      `DELETE https://q.test/api/v1/screenshots/${ID}`,
    ])
  })

  it('maps {error} bodies to QuartApiError with status and code', async () => {
    const f = vi.fn(async () => json({ error: 'company_read_only' }, 403))
    const err = await make(f as unknown as typeof fetch).me().catch((e) => e)
    expect(err).toBeInstanceOf(QuartApiError)
    expect(err.status).toBe(403)
    expect(err.code).toBe('company_read_only')
  })

  it('network failure → QuartNetworkError', async () => {
    const f = vi.fn(async () => {
      throw new TypeError('fetch failed')
    })
    await expect(make(f as unknown as typeof fetch).me()).rejects.toBeInstanceOf(QuartNetworkError)
  })

  it('timeout → QuartNetworkError', async () => {
    const f = vi.fn(
      (_u: string, init: RequestInit) =>
        new Promise<Response>((_, rej) => {
          init.signal!.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError')))
        }),
    )
    const c = new QuartClient({
      baseUrl: 'https://q.test',
      fetch: f as unknown as typeof fetch,
      getToken: () => 't',
      timeoutMs: 10,
    })
    await expect(c.me()).rejects.toBeInstanceOf(QuartNetworkError)
  })

  it('invalid body rejected before fetch', async () => {
    const f = vi.fn(async () => json({}))
    const c = make(f as unknown as typeof fetch)
    const err = await c
      .upsertEntry(ID, { projectId: 'nope', taskId: null, startedAt: 'x', endedAt: null, source: 'desktop' })
      .catch((e) => e)
    expect(err).toBeInstanceOf(QuartValidationError)
    expect(f).not.toHaveBeenCalled()
  })

  it('putObject sends signed headers as-is, 2xx ok, non-2xx upload_failed', async () => {
    const f = vi.fn(async () => new Response(null, { status: 200 }))
    await make(f as unknown as typeof fetch).putObject('https://s3/x', { 'content-type': 'image/webp' }, new Uint8Array([1]))
    const [, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(init.method).toBe('PUT')
    expect(init.headers).toEqual({ 'content-type': 'image/webp' })
    const g = vi.fn(async () => new Response('no', { status: 403 }))
    const err = await make(g as unknown as typeof fetch).putObject('https://s3/x', {}, new Uint8Array([1])).catch((e) => e)
    expect(err).toBeInstanceOf(QuartApiError)
    expect(err.status).toBe(403)
    expect(err.code).toBe('upload_failed')
  })

  it('heartbeat posts the platform', async () => {
    const f = vi.fn(async () => json({ ok: true }))
    await make(f as unknown as typeof fetch).heartbeat('windows')
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://q.test/api/v1/heartbeat')
    expect(init.body).toBe(JSON.stringify({ platform: 'windows' }))
  })

  describe('deviceExchange (Plan 3C: a Clerk session token for a device key)', () => {
    const me = { user: { id: ID, name: 'Sara', email: 'sara@demo.quart', locale: 'fr' } }

    it('posts the Clerk token and the device, with no Authorization header, and returns the key and me', async () => {
      const f = vi.fn(async () => json({ token: 'device-key', me }))
      // A device key left from an earlier session is never sent along.
      const res = await make(f as unknown as typeof fetch, 'old-key').deviceExchange({
        clerkToken: 'eyJ.clerk.token',
        deviceName: '  PC-SARA  ',
        platform: 'windows',
      })
      expect(res).toEqual({ token: 'device-key', me })
      const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('https://q.test/api/v1/auth/device-exchange')
      expect(init.method).toBe('POST')
      expect((init.headers as Record<string, string>).authorization).toBeUndefined()
      expect(JSON.parse(String(init.body))).toEqual({ clerkToken: 'eyJ.clerk.token', deviceName: 'PC-SARA', platform: 'windows' })
    })

    it('checks the body first: no token, or one far too long, never leaves the app', async () => {
      const f = vi.fn(async () => json({}))
      const c = make(f as unknown as typeof fetch)
      for (const clerkToken of ['', 'x'.repeat(8193)]) {
        await expect(c.deviceExchange({ clerkToken, deviceName: 'PC', platform: 'windows' })).rejects.toBeInstanceOf(QuartValidationError)
      }
      expect(f).not.toHaveBeenCalled()
    })

    it('gives each refusal its status and code', async () => {
      for (const [status, code] of [
        [401, 'unauthorized'],
        [401, 'account_incomplete'],
        [401, 'account_deactivated'],
        [401, 'seller_account'],
        [403, 'company_suspended'],
        [503, 'clerk_unavailable'],
        [422, 'validation'],
      ] as const) {
        const f = vi.fn(async () => json({ error: code }, status))
        const err = await make(f as unknown as typeof fetch)
          .deviceExchange({ clerkToken: 't', deviceName: 'PC', platform: 'windows' })
          .catch((e: unknown) => e)
        expect(err).toBeInstanceOf(QuartApiError)
        expect(err).toMatchObject({ status, code })
      }
    })

    it('the password sign-in is gone', () => {
      const c = make(vi.fn() as unknown as typeof fetch) as unknown as Record<string, unknown>
      expect(c.deviceLogin).toBeUndefined()
    })
  })
})
