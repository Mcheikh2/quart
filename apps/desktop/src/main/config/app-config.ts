/**
 * The addresses a build carries, and which of them the environment may override. Pure, so the
 * build (electron.vite.config.ts) and the launch (index.ts) share one tested rule:
 * - The server address and the update feed are fixed when the installer is built, from
 *   `QUART_API_URL` and `QUART_UPDATE_URL`, and both must be https (plain http only to this
 *   computer). A wrong one fails the build.
 * - A packaged app never reads them from the environment at run time, nor trusts the dev
 *   server page (`ELECTRON_RENDERER_URL`): only its own bundled files are loaded.
 * - In development (`electron-vite dev`) the environment overrides them, for a local server.
 */
import { parseServerUrl, secureUrl } from '../../shared/server-url'

type Env = Record<string, string | undefined>

const LOCAL_SERVER = 'http://localhost:3000'
const DEFAULT_SELLER_CONTACT = 'contact@quart.app'

/** The `define` entries of the main process build. Throws on an address the app may not use. */
export function buildDefines(env: Env): Record<string, string> {
  const api = env['QUART_API_URL']?.trim() || LOCAL_SERVER
  const apiUrl = parseServerUrl(api)
  if (apiUrl === null) throw new Error(`QUART_API_URL must be an https address (http only on this computer): ${api}`)
  const feed = env['QUART_UPDATE_URL']?.trim() ?? ''
  if (feed !== '' && secureUrl(feed) === null) {
    throw new Error(`QUART_UPDATE_URL must be an https address (http only on this computer): ${feed}`)
  }
  const seller = env['QUART_SELLER_CONTACT']?.trim() || DEFAULT_SELLER_CONTACT
  return {
    __QUART_DEFAULT_API_URL__: JSON.stringify(apiUrl),
    __QUART_UPDATE_URL__: JSON.stringify(feed),
    __QUART_SELLER_CONTACT__: JSON.stringify(seller),
  }
}

export interface RuntimeConfig {
  /** The default server address (the person may still pick another one on the sign-in screen). */
  apiUrl: string
  /** The update feed, or null when updates are off. */
  updateUrl: string | null
}

/** What the app uses: the built-in values, overridden by the environment in development only. */
export function runtimeConfig(opts: { packaged: boolean; env: Env; built: { apiUrl: string; updateUrl: string } }): RuntimeConfig {
  const { packaged, env, built } = opts
  const builtFeed = built.updateUrl.trim() || null
  if (packaged) return { apiUrl: built.apiUrl, updateUrl: builtFeed }
  const api = env['QUART_API_URL']?.trim()
  const feed = env['QUART_UPDATE_URL']?.trim()
  return {
    apiUrl: (api && parseServerUrl(api)) || built.apiUrl,
    updateUrl: feed && secureUrl(feed) ? feed : builtFeed,
  }
}

/** electron-vite's dev server page, trusted (loaded, and allowed to call the bridge) in development only. */
export function devRendererUrl(packaged: boolean, env: Env): string | undefined {
  if (packaged) return undefined
  return env['ELECTRON_RENDERER_URL']?.trim() || undefined
}
