export interface DisplayInfo {
  id: string
  bounds: { x: number; y: number; width: number; height: number }
  scaleFactor: number
}
export interface Tile {
  id: string
  left: number
  top: number
  width: number
  height: number
}
export interface CompositeLayout {
  width: number
  height: number
  scale: number
  tiles: Tile[]
}

const ok = (d: DisplayInfo): boolean =>
  [d.bounds.x, d.bounds.y, d.bounds.width, d.bounds.height].every(Number.isFinite) &&
  d.bounds.width > 0 &&
  d.bounds.height > 0

/**
 * Lay displays out in DIP space by their bounds (translated so min x/y = 0), scaled by one
 * factor so the total width is at most maxWidth (never upscaled). Tile edges are rounded,
 * so adjacent displays stay adjacent. Gaps between displays are left for the (black) canvas.
 * Displays with invalid bounds are skipped. scaleFactor only concerns the source image
 * size, so it does not affect the layout.
 */
export function layoutComposite(displays: DisplayInfo[], maxWidth: number): CompositeLayout {
  const valid = displays.filter(ok)
  if (valid.length === 0) return { width: 0, height: 0, scale: 1, tiles: [] }
  const minX = Math.min(...valid.map((d) => d.bounds.x))
  const minY = Math.min(...valid.map((d) => d.bounds.y))
  const totalW = Math.max(...valid.map((d) => d.bounds.x + d.bounds.width)) - minX
  const scale = Math.min(1, maxWidth / totalW)
  const tiles = valid.map((d) => {
    const left = Math.round((d.bounds.x - minX) * scale)
    const top = Math.round((d.bounds.y - minY) * scale)
    return {
      id: d.id,
      left,
      top,
      width: Math.max(1, Math.round((d.bounds.x - minX + d.bounds.width) * scale) - left),
      height: Math.max(1, Math.round((d.bounds.y - minY + d.bounds.height) * scale) - top)
    }
  })
  const width = Math.max(...tiles.map((t) => t.left + t.width))
  const height = Math.max(...tiles.map((t) => t.top + t.height))
  return { width, height, scale, tiles }
}
