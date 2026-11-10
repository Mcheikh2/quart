/**
 * The Quart server address a person may type in "Advanced". Pure (no Node or Electron), so the
 * renderer can check it as it is typed and the main process checks it again before saving.
 */
import { z } from 'zod'

const MAX_LENGTH = 2048
/** Plain http is only allowed to this computer (a local test server). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The parsed address when it is https, or http to this computer, with no credentials; null for
 * anything else (another scheme, plain http to another host, not a URL). Used for every address
 * the app sends to or downloads from: the server, the update feed.
 */
export function secureUrl(input: string): URL | null {
  let u: URL
  try {
    u = new URL(input.trim())
  } catch {
    return null
  }
  const ok =
    (u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOSTS.has(u.hostname))) &&
    u.hostname !== '' &&
    u.username === '' &&
    u.password === ''
  return ok ? u : null
}

/**
 * An http(s) address, https unless the host is this computer, with no credentials, query or
 * fragment. Parses to the normalised form: lower-case host, no trailing slash.
 */
export const serverUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_LENGTH)
  .transform((input, ctx) => {
    const u = secureUrl(input)
    const ok =
      u !== null &&
      u.search === '' &&
      u.hash === '' &&
      // `new URL` drops an empty "?" or "#"; the text must not have them either.
      !/[?#]/.test(input)
    if (!ok) {
      ctx.addIssue({ code: 'custom', message: 'https only, http only on this computer' })
      return z.NEVER
    }
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`
  })

/** The normalised address, or null when it isn't one the app may use. */
export function parseServerUrl(input: string): string | null {
  const r = serverUrlSchema.safeParse(input)
  return r.success ? r.data : null
}

/** "quart.example.com" or "localhost:3100", for the sign-in footer. */
export function serverHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
