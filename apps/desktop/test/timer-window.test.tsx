/**
 * Plan 3C keeps Clerk out of the timer window (spec §4.2): it stays on its own local content,
 * CSP and bridge. Sign-in carries no e-mail or password over IPC any more; the window only asks
 * the main process to start the sign-in.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BridgeArgError, bridgeArgs, parseBridgeArgs } from '../src/main/ipc'
import { SignIn } from '../src/renderer/src/screens/SignIn'
import { BRIDGE_COMMANDS } from '../src/shared/bridge'
import { makeView } from './fixtures/view'

const DESKTOP = resolve(import.meta.dirname, '..')
/** The timer window's policy (no remote origin of any kind). */
const TIMER_CSP =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'"

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await filesUnder(p)))
    else if (/\.(tsx?|html|css)$/.test(e.name)) out.push(p)
  }
  return out
}

describe("the timer window's CSP and bridge are unchanged", () => {
  it('its CSP has no remote origin, Clerk included', async () => {
    for (const page of ['src/renderer/index.html', 'src/renderer/harness.html']) {
      const html = await readFile(join(DESKTOP, page), 'utf8')
      const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html)?.[1]
      expect(csp, page).toBe(TIMER_CSP)
    }
  })

  it('sign-in carries no e-mail or password: the window only asks main to start it', () => {
    expect(parseBridgeArgs('signIn', [])).toEqual([])
    for (const args of [['sara@demo.quart', 'demo-password-1'], ['sara@demo.quart'], [{ email: 'sara@demo.quart', password: 'x' }]]) {
      expect(() => parseBridgeArgs('signIn', args)).toThrow(BridgeArgError)
    }
    // The same commands as before, and none of them takes a password or a token.
    expect([...BRIDGE_COMMANDS].sort()).toEqual(
      [
        'deleteScreenshot',
        'dismissNotice',
        'getView',
        'openWebDashboard',
        'resolveIdle',
        'runNoticeAction',
        'setLocale',
        'setServerUrl',
        'shotThumb',
        'signIn',
        'signOut',
        'start',
        'stop',
        'switchTo',
        'windowControl',
      ].sort(),
    )
    expect(Object.keys(bridgeArgs).sort()).toEqual([...BRIDGE_COMMANDS].sort())
  })

  it('no Clerk code in the timer window: its renderer, its preload and the shared bridge', async () => {
    const files = [
      ...(await filesUnder(join(DESKTOP, 'src/renderer'))),
      ...(await filesUnder(join(DESKTOP, 'src/preload'))),
      ...(await filesUnder(join(DESKTOP, 'src/shared'))),
    ]
    expect(files.length).toBeGreaterThan(20)
    for (const f of files) {
      const text = await readFile(f, 'utf8')
      expect(text, f).not.toMatch(/['"]@clerk\//)
      expect(text, f).not.toMatch(/clerk\.(com|accounts\.dev)|clerk\.[a-z0-9-]+\.lcl\.dev/i)
      // server-url.ts names a URL's own credentials only, to refuse an address that has some.
      if (!f.endsWith('server-url.ts')) expect(text, f).not.toMatch(/password/i)
    }
    // The preload's sign-in passes nothing on.
    const preload = await readFile(join(DESKTOP, 'src/preload/index.ts'), 'utf8')
    expect(preload).toMatch(/signIn: \(\) => invoke\('signIn'\)/)
  })

  it('signed out, the window is a launcher: "Se connecter" and no field for an e-mail or a password', () => {
    for (const locale of ['fr', 'en'] as const) {
      const view = makeView({ signedIn: false, user: null, company: null, projects: [], locale })
      const html = renderToStaticMarkup(<SignIn view={view} />)
      expect(html).toContain(locale === 'fr' ? 'Connexion' : 'Log in')
      expect(html).toContain(locale === 'fr' ? 'Utilisez votre compte Quart.' : 'Use your Quart account.')
      expect(html).toMatch(/<button type="submit"[^>]*>(<[^>]+>)*[^<]*(Se connecter|Log in)/)
      expect(html).not.toMatch(/type="(email|password)"/)
      expect(html).not.toMatch(/autoComplete|autocomplete="(username|current-password)"/)
    }
  })
})
