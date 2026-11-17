/**
 * What only a development build has (Plan 3C, spec §4.2): the "Avancé" server address, and the
 * fake Clerk token source that runs the sign-in against a fake-mode web. A packaged build has one
 * fixed server (each server needs its own Clerk instance) and signs in through Clerk only.
 *
 * Each is pinned twice: what the code does when `import.meta.env.DEV` is false, and what a
 * production bundle contains at all (`electron-vite build` runs Vite in production mode, which
 * replaces `import.meta.env.DEV` with `false` and drops what hangs on it).
 */
import { join, resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { build, type Rollup } from 'vite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clerkTokenSource, NO_CLERK_SIGN_IN } from '../src/main/auth/clerk-token-source'
import { SignIn } from '../src/renderer/src/screens/SignIn'
import { makeView } from './fixtures/view'

const DESKTOP = resolve(import.meta.dirname, '..')

/** Bundles one entry as the real build would in `mode`, everything but this app's own files left out. */
async function bundle(entry: string, mode: 'production' | 'development'): Promise<string> {
  // Vite reads the mode's DEV/PROD from NODE_ENV, which the test runner sets to "test".
  const nodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = mode
  try {
    const out = await build({
      configFile: false,
      envFile: false,
      root: DESKTOP,
      mode,
      logLevel: 'silent',
      build: {
        write: false,
        minify: false,
        ssr: join(DESKTOP, entry),
        rollupOptions: { external: (id) => !/^[./\\]|^[A-Za-z]:|^\0/.test(id) },
      },
    })
    const outputs = (Array.isArray(out) ? out : [out]) as Rollup.RollupOutput[]
    return outputs
      .flatMap((o) => o.output)
      .map((c) => (c.type === 'chunk' ? c.code : String(c.source)))
      .join('\n')
  } finally {
    process.env.NODE_ENV = nodeEnv
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('development builds only', () => {
  const signedOut = makeView({ signedIn: false, user: null, company: null, projects: [], lastShot: null })

  it('Avancé server field exists only in dev builds', async () => {
    const dev = renderToStaticMarkup(<SignIn view={signedOut} />)
    expect(dev).toContain('Avancé')
    expect(dev).toContain('aria-controls="advanced"')

    vi.stubEnv('DEV', false)
    const prod = renderToStaticMarkup(<SignIn view={signedOut} />)
    expect(prod).not.toContain('Avancé')
    expect(prod).not.toContain('advanced')
    // The launcher itself is there either way.
    expect(prod).toContain('Se connecter')

    // Not in a production bundle at all.
    expect(await bundle('src/renderer/src/screens/SignIn.tsx', 'development')).toContain('desktop.signIn.advanced')
    const shipped = await bundle('src/renderer/src/screens/SignIn.tsx', 'production')
    expect(shipped).toContain('desktop.signIn.lede')
    expect(shipped).not.toContain('desktop.signIn.advanced')
    expect(shipped).not.toContain('desktop.signIn.server')
  })

  it('the fake token source is absent from production builds', async () => {
    const env = { QUART_FAKE_CLERK: '1', QUART_DEV_EMAIL: 'sara@demo.quart' }
    const baseUrl = () => 'http://127.0.0.1:3200'
    // In development, with the flag, the sign-in is the fake one; without the flag it isn't.
    expect(await clerkTokenSource(env, { baseUrl })).not.toBe(NO_CLERK_SIGN_IN)
    expect(await clerkTokenSource({ QUART_DEV_EMAIL: 'sara@demo.quart' }, { baseUrl })).toBe(NO_CLERK_SIGN_IN)

    // A production build ignores the flag...
    vi.stubEnv('DEV', false)
    expect(await clerkTokenSource(env, { baseUrl })).toBe(NO_CLERK_SIGN_IN)

    // ...and doesn't contain the fake at all.
    expect(await bundle('src/main/index.ts', 'development')).toContain('/api/dev/fake-clerk')
    const shipped = await bundle('src/main/index.ts', 'production')
    expect(shipped).toContain('trackerBridge')
    expect(shipped).not.toContain('/api/dev/fake-clerk')
    expect(shipped).not.toContain('QUART_DEV_EMAIL')
  }, 60_000)
})
