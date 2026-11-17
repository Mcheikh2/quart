/**
 * The development-only token source (Plan 3C Task 6a): it plays the Clerk sign-in against a
 * fake-mode web's `POST /api/dev/fake-clerk`, so the desktop runs end to end without keys.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QuartNetworkError } from '../src/main/api/errors'
import { createFakeClerkTokenSource } from '../src/main/auth/fake-clerk-token-source'

interface Call {
  url: string
  body: Record<string, unknown>
  cookie: string | null
}

/** The fake-mode web's dev route, as far as the desktop uses it. */
function fakeWeb() {
  const calls: Call[] = []
  let signedIn = false
  let tokens = 0
  const reply = (body: unknown, cookies: string[] = []) => {
    const headers = new Headers({ 'content-type': 'application/json' })
    for (const c of cookies) headers.append('set-cookie', c)
    return new Response(JSON.stringify(body), { status: 200, headers })
  }
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    const cookie = new Headers(init.headers).get('cookie')
    calls.push({ url, body, cookie })
    const client = 'quart_fake_client=c1; Path=/; HttpOnly; SameSite=lax'
    switch (body.op) {
      case 'signIn.password':
        if (body.password !== 'demo-password-1') return reply({ ok: false, error: { code: 'form_password_incorrect' } }, [client])
        signedIn = true
        return reply({ ok: true, status: 'signed_in' }, [client, 'quart_fake_clerk=s1; Path=/; HttpOnly; SameSite=lax'])
      case 'session.token':
        if (!signedIn || !cookie?.includes('quart_fake_clerk=s1')) return reply({ ok: false, error: { code: 'signed_out' } }, [client])
        return reply({ ok: true, status: 'token', token: `fake_jwt_${++tokens}` }, [client])
      case 'signOut':
        signedIn = false
        return reply({ ok: true, status: 'signed_out' }, [client, 'quart_fake_clerk=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT'])
      default:
        return reply({ ok: false, error: { code: 'unknown_operation' } })
    }
  })
  return { calls, fetch }
}

let web: ReturnType<typeof fakeWeb>
let consoleSpies: Array<ReturnType<typeof vi.spyOn>>

beforeEach(() => {
  web = fakeWeb()
  consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level))
})
afterEach(() => {
  // It never prints anything, least of all a token.
  for (const s of consoleSpies) {
    expect(s).not.toHaveBeenCalled()
    s.mockRestore()
  }
})

const make = (over: Partial<Parameters<typeof createFakeClerkTokenSource>[0]> = {}) =>
  createFakeClerkTokenSource({
    baseUrl: () => 'http://127.0.0.1:3200/',
    email: 'sara@demo.quart',
    fetch: web.fetch as unknown as typeof fetch,
    ...over,
  })

describe('the fake Clerk token source (development only)', () => {
  it('signs in with the demo password, then gives the session token, sending the cookies back', async () => {
    const source = make()
    expect(await source.getToken()).toBe('fake_jwt_1')
    expect(web.calls.map((c) => [c.url, c.body])).toEqual([
      ['http://127.0.0.1:3200/api/dev/fake-clerk', { op: 'signIn.password', emailAddress: 'sara@demo.quart', password: 'demo-password-1' }],
      ['http://127.0.0.1:3200/api/dev/fake-clerk', { op: 'session.token' }],
    ])
    expect(web.calls[0]!.cookie).toBeNull()
    expect(web.calls[1]!.cookie).toContain('quart_fake_clerk=s1')
    expect(web.calls[1]!.cookie).toContain('quart_fake_client=c1')
    // Each sign-in is a fresh one, so each token is new.
    expect(await source.getToken()).toBe('fake_jwt_2')
  })

  it('signs out of the fake session, and forgets its cookie', async () => {
    const source = make()
    await source.getToken()
    await source.signOut()
    expect(web.calls.at(-1)).toMatchObject({ body: { op: 'signOut' } })
    expect(web.calls.at(-1)!.cookie).toContain('quart_fake_clerk=s1')
    // Signed out, a session token is refused.
    web.calls.length = 0
    await expect(source.getToken()).resolves.toBe('fake_jwt_2')
    expect(web.calls[0]!.cookie).not.toContain('quart_fake_clerk')
  })

  it('takes another password, for an account the fake signed up', async () => {
    await expect(make({ password: 'wrong-password' }).getToken()).rejects.toThrow(/form_password_incorrect/)
  })

  it('without QUART_DEV_EMAIL it says what to set', async () => {
    await expect(make({ email: '' }).getToken()).rejects.toThrow(/QUART_DEV_EMAIL/)
    expect(web.fetch).not.toHaveBeenCalled()
  })

  it('a server out of reach is offline', async () => {
    const source = make({
      fetch: (async () => {
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch,
    })
    await expect(source.getToken()).rejects.toBeInstanceOf(QuartNetworkError)
  })

  it('a server that is not in fake mode answers 404: it says so', async () => {
    const source = make({ fetch: (async () => new Response('Not found', { status: 404 })) as unknown as typeof fetch })
    await expect(source.getToken()).rejects.toThrow(/QUART_FAKE_CLERK=1/)
  })

  it('sign-out with no session asks nothing', async () => {
    await make().signOut()
    expect(web.fetch).not.toHaveBeenCalled()
  })
})
