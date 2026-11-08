import { describe, expect, it } from 'vitest'
import { layoutComposite } from '../src/main/capture/composite'

describe('layoutComposite', () => {
  it('composites displays by bounds and scales to max width', () => {
    const l = layoutComposite(
      [
        { id: 'a', bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 },
        { id: 'b', bounds: { x: 0, y: 100, width: 1920, height: 1080 }, scaleFactor: 1.5 }
      ],
      1920
    )
    expect(l.scale).toBe(0.5)
    expect(l.width).toBe(1920)
    expect(l.height).toBe(590)
    expect(l.tiles).toEqual([
      { id: 'a', left: 0, top: 0, width: 960, height: 540 },
      { id: 'b', left: 960, top: 50, width: 960, height: 540 }
    ])
  })
  it('does not upscale a small layout', () => {
    const l = layoutComposite([{ id: 'a', bounds: { x: 10, y: 10, width: 800, height: 600 }, scaleFactor: 2 }], 1920)
    expect(l.scale).toBe(1)
    expect(l.tiles[0]).toEqual({ id: 'a', left: 0, top: 0, width: 800, height: 600 })
  })
  it('returns empty layout for no/invalid displays', () => {
    expect(layoutComposite([], 1920).tiles).toEqual([])
    const l = layoutComposite([{ id: 'x', bounds: { x: 0, y: 0, width: 0, height: 10 }, scaleFactor: 1 }], 1920)
    expect(l.tiles).toEqual([])
  })
})
