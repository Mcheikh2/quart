/**
 * The Quart server address a person may type in "Advanced". Pure (no Node or Electron), so the
 * renderer can check it as it is typed and the main process checks it again before saving.
 */
import { z } from 'zod'

const MAX_LENGTH = 2048
/** Plain http is only allowed to this computer (a local test server). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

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
    let u: URL
    try {
      u = new URL(input)
    } catch {
      ctx.addIssue({ code: 'custom', message: 'not a URL' })
      return z.NEVER
    }
    const local = LOCAL_HOSTS.has(u.hostname)
    const ok =
      (u.protocol === 'https:' || (u.protocol === 'http:' && local)) &&
      u.hostname !== '' &&
      u.username === '' &&
      u.password === '' &&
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
