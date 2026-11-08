import sharp from 'sharp'
import { MAX_SCREENSHOT_BYTES, MAX_THUMB_BYTES } from '@quart/shared'
import type { CompositeLayout } from './composite'

export class EncodeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'EncodeError'
  }
}

export interface EncodedShot {
  full: Buffer
  thumb: Buffer
  width: number
  height: number
}

const BLUR_SIGMA = 12
const THUMB_WIDTH = 320
const QUALITIES = [80, 70, 60, 50, 40, 30]
const THUMB_QUALITIES = [60, 50, 40, 30, 20, 10]
const MIN_WIDTH = 320

/**
 * Build the composite (black canvas + each display image resized into its tile) and encode
 * it to WebP. `input` is a map of display id -> PNG, or a single PNG covering the whole
 * canvas. Throws EncodeError when an image cannot be decoded or the byte caps cannot be met.
 */
export async function encodeShot(
  input: Buffer | Map<string, Buffer>,
  opts: { blur: boolean; layout: CompositeLayout }
): Promise<EncodedShot> {
  const { layout, blur } = opts
  if (layout.width < 1 || layout.height < 1 || layout.tiles.length === 0) throw new EncodeError('empty layout')
  try {
    const sources: Array<[Buffer, { left: number; top: number; width: number; height: number }]> = []
    if (Buffer.isBuffer(input)) sources.push([input, { left: 0, top: 0, width: layout.width, height: layout.height }])
    else
      for (const t of layout.tiles) {
        const img = input.get(t.id)
        if (img) sources.push([img, t])
      }
    if (sources.length === 0) throw new EncodeError('no images for layout')
    const overlays = await Promise.all(
      sources.map(async ([img, t]) => ({
        input: await sharp(img).resize(t.width, t.height, { fit: 'fill' }).png().toBuffer(),
        left: t.left,
        top: t.top
      }))
    )
    let base = await sharp({
      create: { width: layout.width, height: layout.height, channels: 3, background: '#000000' }
    })
      .composite(overlays)
      .png()
      .toBuffer()
    if (blur) base = await sharp(base).blur(BLUR_SIGMA).png().toBuffer()

    let full: Buffer | null = null
    let width = layout.width
    let height = layout.height
    while (!full) {
      for (const q of QUALITIES) {
        const buf = await sharp(base).resize(width, height).webp({ quality: q }).toBuffer()
        if (buf.length <= MAX_SCREENSHOT_BYTES) {
          full = buf
          break
        }
      }
      if (full) break
      width = Math.round(width * 0.75)
      height = Math.max(1, Math.round(height * 0.75))
      if (width < MIN_WIDTH) throw new EncodeError('cannot meet full-size byte cap')
    }

    const tw = Math.min(THUMB_WIDTH, layout.width)
    const th = Math.max(1, Math.round((layout.height * tw) / layout.width))
    for (const q of THUMB_QUALITIES) {
      const thumb = await sharp(base).resize(tw, th).webp({ quality: q }).toBuffer()
      if (thumb.length <= MAX_THUMB_BYTES) return { full, thumb, width, height }
    }
    throw new EncodeError('cannot meet thumbnail byte cap')
  } catch (e) {
    if (e instanceof EncodeError) throw e
    throw new EncodeError(`encode failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
}
