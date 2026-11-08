import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { MAX_SCREENSHOT_BYTES, MAX_THUMB_BYTES } from '@quart/shared'
import { layoutComposite } from '../src/main/capture/composite'
import { EncodeError, encodeShot } from '../src/main/capture/encode'

const noisy = async (w: number, h: number, sigma = 40) =>
  sharp({ create: { width: w, height: h, channels: 3, background: '#808080', noise: { type: 'gaussian', mean: 128, sigma } } })
    .png()
    .toBuffer()

/** Left half white, right half black with sharp edges: blur visibly alters it. */
const stripes = async (w: number, h: number) => {
  const raw = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) raw.fill(Math.floor(x / 4) % 2 ? 255 : 0, (y * w + x) * 3, (y * w + x) * 3 + 3)
  return sharp(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer()
}

const oneDisplay = (w: number, h: number) =>
  layoutComposite([{ id: 'a', bounds: { x: 0, y: 0, width: w, height: h }, scaleFactor: 1 }], 1920)

describe('encodeShot', () => {
  it('produces WebP under the byte caps', async () => {
    const layout = oneDisplay(3840, 1080)
    const out = await encodeShot(await noisy(3840, 1080), { blur: false, layout })
    const full = await sharp(out.full).metadata()
    const thumb = await sharp(out.thumb).metadata()
    expect(full.format).toBe('webp')
    expect(full.width).toBeLessThanOrEqual(1920)
    expect(out.width).toBe(full.width)
    expect(out.height).toBe(full.height)
    expect(out.full.length).toBeLessThanOrEqual(MAX_SCREENSHOT_BYTES)
    expect(thumb.format).toBe('webp')
    expect(thumb.width).toBe(320)
    expect(out.thumb.length).toBeLessThanOrEqual(MAX_THUMB_BYTES)
  })
  it('composites a map of per-display images', async () => {
    const layout = layoutComposite(
      [
        { id: 'a', bounds: { x: 0, y: 0, width: 800, height: 600 }, scaleFactor: 1 },
        { id: 'b', bounds: { x: 800, y: 0, width: 800, height: 600 }, scaleFactor: 1 }
      ],
      1920
    )
    const images = new Map([
      ['a', await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#ff0000' } }).png().toBuffer()],
      ['b', await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#0000ff' } }).png().toBuffer()]
    ])
    const out = await encodeShot(images, { blur: false, layout })
    expect(out.width).toBe(1600)
    const { data } = await sharp(out.full).raw().toBuffer({ resolveWithObject: true })
    expect(data[(300 * 1600 + 100) * 3]!).toBeGreaterThan(200) // red on left
    expect(data[(300 * 1600 + 1500) * 3 + 2]!).toBeGreaterThan(200) // blue on right
  })
  it('blur changes pixels', async () => {
    const layout = oneDisplay(1280, 400)
    const png = await stripes(1280, 400)
    const a = await encodeShot(png, { blur: false, layout })
    const b = await encodeShot(png, { blur: true, layout })
    const ra = await sharp(a.full).raw().toBuffer()
    const rb = await sharp(b.full).raw().toBuffer()
    let diff = 0
    for (let i = 0; i < ra.length; i++) diff += Math.abs(ra[i]! - rb[i]!)
    expect(diff / ra.length).toBeGreaterThan(20)
    const ta = await sharp(a.thumb).raw().toBuffer()
    const tb = await sharp(b.thumb).raw().toBuffer()
    expect(Buffer.compare(ta, tb)).not.toBe(0)
  })
  it('throws EncodeError for an empty layout or bad image', async () => {
    await expect(encodeShot(Buffer.from('nope'), { blur: false, layout: oneDisplay(100, 100) })).rejects.toBeInstanceOf(EncodeError)
    await expect(encodeShot(Buffer.alloc(0), { blur: false, layout: layoutComposite([], 1920) })).rejects.toBeInstanceOf(EncodeError)
  })
})
