/**
 * Downloads a screenshot thumbnail from its signed link, in the main process only. Bounded:
 * anything but webp, png or jpeg is refused before the body is read, and the body is read as a
 * stream and abandoned as soon as it passes `maxBytes`, whether or not the server declared a
 * length (a chunked answer, or a misbehaving proxy, never gets buffered whole).
 */
import type { FetchedImage } from '../tracker'

const IMAGE_TYPES = new Set(['image/webp', 'image/png', 'image/jpeg'])

export interface FetchImageOptions {
  maxBytes: number
  timeoutMs?: number
  fetch?: typeof fetch
}

export async function fetchImage(url: string, opts: FetchImageOptions): Promise<FetchedImage> {
  const doFetch = opts.fetch ?? ((...a) => globalThis.fetch(...a))
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(new Error('Thumbnail request timed out')), opts.timeoutMs ?? 15_000)
  try {
    const res = await doFetch(url, { signal: abort.signal })
    const body = res.body
    const stop = async (message: string): Promise<never> => {
      abort.abort(new Error(message))
      await body?.cancel().catch(() => undefined)
      throw new Error(message)
    }
    if (!res.ok) return await stop(`Thumbnail request answered ${res.status}`)
    const contentType = res.headers.get('content-type') ?? ''
    if (!IMAGE_TYPES.has(contentType.split(';')[0]!.trim().toLowerCase())) return await stop('The thumbnail is not an image')
    if (Number(res.headers.get('content-length') ?? 0) > opts.maxBytes) return await stop('Thumbnail too large')
    if (!body) return { contentType, bytes: new Uint8Array() }

    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > opts.maxBytes) {
        abort.abort(new Error('Thumbnail too large'))
        await reader.cancel().catch(() => undefined)
        throw new Error('Thumbnail too large')
      }
      chunks.push(value)
    }
    const bytes = new Uint8Array(total)
    let at = 0
    for (const c of chunks) {
      bytes.set(c, at)
      at += c.byteLength
    }
    return { contentType, bytes }
  } finally {
    clearTimeout(timer)
  }
}
