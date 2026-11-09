import { describe, expect, it, vi } from 'vitest'
import { fetchImage } from '../src/main/api/fetch-image'

const MAX = 1000

/** A body that streams `chunks` chunks of `size` bytes, counting how many were read. */
function streaming(chunks: number, size: number) {
  const state = { pulled: 0, cancelled: false }
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= chunks) return controller.close()
      state.pulled++
      controller.enqueue(new Uint8Array(size).fill(7))
    },
    cancel() {
      state.cancelled = true
    },
  })
  return { body, state }
}

const fakeFetch = (res: Response) => vi.fn(async (_url: string, _init?: RequestInit) => res) as unknown as typeof fetch

describe('fetchImage', () => {
  it('returns the type and bytes of a small image', async () => {
    const res = new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/webp' } })
    expect(await fetchImage('https://store.test/t', { fetch: fakeFetch(res), maxBytes: MAX })).toEqual({
      contentType: 'image/webp',
      bytes: new Uint8Array([1, 2, 3]),
    })
  })

  it('stops reading as soon as a body with no Content-Length passes the cap', async () => {
    // 500 chunks of 100 bytes: 50 000 bytes, far past the 1 000-byte cap, and no length header.
    const { body, state } = streaming(500, 100)
    const res = new Response(body, { headers: { 'content-type': 'image/webp' } })
    await expect(fetchImage('https://store.test/t', { fetch: fakeFetch(res), maxBytes: MAX })).rejects.toThrow(/too large/i)
    expect(state.pulled).toBeLessThan(20)
    expect(state.cancelled).toBe(true)
  })

  it('refuses a declared length past the cap, or anything but an image, without reading the body', async () => {
    const big = streaming(5, 100)
    const declared = new Response(big.body, { headers: { 'content-type': 'image/webp', 'content-length': '5000' } })
    await expect(fetchImage('https://store.test/t', { fetch: fakeFetch(declared), maxBytes: MAX })).rejects.toThrow(/too large/i)
    expect(big.state.pulled).toBeLessThanOrEqual(1)

    const html = streaming(5, 100)
    const page = new Response(html.body, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    await expect(fetchImage('https://store.test/t', { fetch: fakeFetch(page), maxBytes: MAX })).rejects.toThrow(/not an image/i)
    expect(html.state.pulled).toBeLessThanOrEqual(1)
  })

  it('refuses an error answer and passes a timeout signal to fetch', async () => {
    const f = fakeFetch(new Response('nope', { status: 403 }))
    await expect(fetchImage('https://store.test/t', { fetch: f, maxBytes: MAX })).rejects.toThrow(/403/)
    const init = (f as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[0]![1]
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })
})
