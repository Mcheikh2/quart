/**
 * The window is a launcher for the sign-in, which happens in the person's own browser: it keeps
 * its own local content, its policy and its short list of commands, and never sees a password, a
 * code or a key.
 */
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { BRIDGE_COMMANDS, commandName } from '../ui/src/bridge'
import { SignIn } from '../ui/src/screens/SignIn'
import { makeView } from './fixtures/view'

const DESKTOP = resolve(import.meta.dirname, '..')
/** The timer window's policy (no remote origin of any kind). */
const TIMER_CSP =
  "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'"
/** The way to the app's own commands: Tauri answers `ipc:` itself, nothing leaves the computer. */
const IPC = 'ipc: http://ipc.localhost'

type Policy = Record<string, string>

const policy = (csp: string): Policy =>
  Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+(.*)/s).slice(0, 2) as [string, string]))

const readText = (path: string) => readFile(join(DESKTOP, path), 'utf8')

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...(await filesUnder(p)))
    else if (/\.(tsx?|html|css)$/.test(e.name)) out.push(p)
  }
  return out
}

describe("the timer window's policy and bridge", () => {
  it('its CSP has no remote origin, only the way to its own commands', async () => {
    const meta = async (page: string) => /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(await readText(page))?.[1] ?? ''
    expect(await meta('ui/harness.html')).toBe(TIMER_CSP)
    expect(policy(await meta('ui/index.html'))).toEqual({ ...policy(TIMER_CSP), 'connect-src': `'self' ${IPC}` })
    // The built app's policy, which Tauri sends with the page: the same, with nothing left to a default.
    const config = JSON.parse(await readText('app/tauri.conf.json')) as { app: { security: { csp: string } } }
    expect(policy(config.app.security.csp)).toEqual({
      ...policy(TIMER_CSP),
      'script-src': "'self'",
      'font-src': "'self'",
      'connect-src': IPC,
    })
  })

  it('it may call the commands of the bridge, listen to the view and move the window, nothing else', async () => {
    const capability = JSON.parse(await readText('app/capabilities/main.json')) as { windows: string[]; permissions: string[]; remote?: unknown }
    expect(capability.windows).toEqual(['main'])
    expect(capability.remote).toBeUndefined()
    const allowed = BRIDGE_COMMANDS.map((c) => `allow-${commandName(c).replaceAll('_', '-')}`)
    expect([...capability.permissions].sort()).toEqual(
      [...allowed, 'core:event:allow-listen', 'core:event:allow-unlisten', 'core:window:allow-start-dragging'].sort(),
    )
  })

  it('no command takes a password, a code or a key', () => {
    expect([...BRIDGE_COMMANDS].sort()).toEqual(
      [
        'cancelSignIn',
        'deleteScreenshot',
        'dismissNotice',
        'getView',
        'openWebDashboard',
        'reopenSignIn',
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
  })

  it('no Clerk code and no password field in the window, and its sign-in passes nothing on', async () => {
    const files = await filesUnder(join(DESKTOP, 'ui'))
    expect(files.length).toBeGreaterThan(20)
    for (const f of files) {
      const text = await readFile(f, 'utf8')
      expect(text, f).not.toMatch(/['"]@clerk\//)
      expect(text, f).not.toMatch(/clerk\.(com|accounts\.dev)|clerk\.[a-z0-9-]+\.lcl\.dev/i)
      expect(text, f).not.toMatch(/password/i)
    }
    expect(await readText('ui/src/bridge.ts')).toMatch(/signIn: \(\) => call\('signIn'\)/)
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

  it('while the browser has the sign-in, the window says so: open the page again, or cancel', () => {
    const waiting = (locale: 'fr' | 'en') =>
      renderToStaticMarkup(
        <SignIn view={makeView({ signedIn: false, browserSignIn: true, user: null, company: null, projects: [], locale })} />,
      )
    const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/gs)].map((m) => m[1]!.replace(/<[^>]+>/g, ''))
    expect(waiting('fr')).toContain('Continuez dans votre navigateur')
    expect(buttons(waiting('fr'))).toEqual(['Rouvrir la page', 'Annuler'])
    expect(waiting('en')).toContain('Continue in your browser')
    expect(buttons(waiting('en'))).toEqual(['Open the page again', 'Cancel'])
    expect(waiting('en')).not.toContain('Use your Quart account.')
  })
})
