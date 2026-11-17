/**
 * DEVELOPMENT ONLY: a Clerk sign-in played against a fake-mode web, so the desktop runs end to
 * end without Clerk keys (Plan 3C Task 6a). Start the web with
 * `QUART_FAKE_CLERK=1 pnpm --filter @quart/web dev -H 127.0.0.1 -p 3200` and the app with
 * `QUART_FAKE_CLERK=1 QUART_DEV_EMAIL=sara@demo.quart`.
 *
 * Each `getToken` signs in through `POST /api/dev/fake-clerk` (`signIn.password`, the demo
 * password unless `QUART_DEV_PASSWORD` says another), then asks for the session's token
 * (`session.token`: a minute, made for `quart-auth://app`), which the app trades at
 * `device-exchange` like a real one. `signOut` ends that fake session.
 *
 * Only `clerk-token-source.ts` imports it, behind `import.meta.env.DEV`, so a production build
 * never contains it. Nothing here is ever logged; the fake session's cookies live in memory only.
 */
import { QuartNetworkError } from '../api/errors'
import type { ClerkTokenSource } from './clerk-token-source'

/** The fake-mode web's password for the seeded demo people (`DEMO_PASSWORD`). */
const DEMO_PASSWORD = 'demo-password-1'
const TIMEOUT_MS = 15_000

export interface FakeClerkOptions {
  /** The Quart server the app talks to: the fake-mode web serves the fake Clerk too. */
  baseUrl: () => string
  /** Who signs in (`QUART_DEV_EMAIL`). */
  email: string
  /** Their password (`QUART_DEV_PASSWORD`), for an account the fake signed up; the demo one by default. */
  password?: string
  fetch?: typeof fetch
}

interface FakeReply {
  ok?: boolean
  status?: string
  token?: unknown
  error?: { code?: string }
}

export function createFakeClerkTokenSource(opts: FakeClerkOptions): ClerkTokenSource {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a))
  /** The fake session's cookies (`quart_fake_client`, `quart_fake_clerk`), as a browser would keep them. */
  const jar = new Map<string, string>()

  const call = async (body: Record<string, unknown>): Promise<FakeReply> => {
    const url = opts.baseUrl().replace(/\/+$/, '') + '/api/dev/fake-clerk'
    const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' }
    if (jar.size > 0) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    let res: Response
    try {
      res = await doFetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch (e) {
      throw new QuartNetworkError('The fake Clerk could not be reached', { cause: e })
    }
    keepCookies(jar, res.headers)
    if (res.status === 404) {
      throw new Error('The server has no fake Clerk: start the web with QUART_FAKE_CLERK=1 (next dev, on 127.0.0.1)')
    }
    const reply = (await res.json().catch(() => null)) as FakeReply | null
    if (!res.ok || !reply) throw new Error(`The fake Clerk answered HTTP ${res.status}`)
    return reply
  }

  return {
    async getToken() {
      if (!opts.email) throw new Error('Set QUART_DEV_EMAIL to the address the fake Clerk signs in as')
      const signIn = await call({ op: 'signIn.password', emailAddress: opts.email, password: opts.password ?? DEMO_PASSWORD })
      if (signIn.ok !== true || signIn.status !== 'signed_in') {
        throw new Error(`The fake Clerk refused the sign-in (${signIn.error?.code ?? signIn.status ?? 'unknown'})`)
      }
      const session = await call({ op: 'session.token' })
      if (session.ok !== true || typeof session.token !== 'string' || session.token === '') {
        throw new Error(`The fake Clerk gave no session token (${session.error?.code ?? 'unknown'})`)
      }
      return session.token
    },
    async signOut() {
      if (!jar.has('quart_fake_clerk')) return
      await call({ op: 'signOut' })
      jar.delete('quart_fake_clerk')
    },
  }
}

/** Keeps the cookies an answer sets, and forgets the ones it clears (empty, or expired). */
function keepCookies(jar: Map<string, string>, headers: Headers): void {
  const lines = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  for (const line of lines) {
    const [pair = '', ...attrs] = line.split(';')
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    const expired = attrs.some((a) => {
      const [k = '', v = ''] = a.split('=').map((x) => x.trim())
      if (/^max-age$/i.test(k)) return Number(v) <= 0
      if (/^expires$/i.test(k)) return Date.parse(v) <= Date.now()
      return false
    })
    if (value === '' || expired) jar.delete(name)
    else jar.set(name, value)
  }
}
