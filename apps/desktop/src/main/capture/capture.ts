import { desktopCapturer, screen } from 'electron'
import type { DisplayInfo } from './composite'
import { matchSources } from './sources'

export interface ScreenCapturer {
  captureAll(): Promise<{ displays: DisplayInfo[]; images: Map<string, Buffer /* PNG */> }>
}

/**
 * Thin Electron adapter (needs a running app, so not unit-tested); the display ↔ source pairing
 * is `matchSources`. A display it can't capture is logged and left out: with none left the
 * result is empty, and the tracker shows a "capture failed" notice instead of skipping silently.
 */
export class ElectronScreenCapturer implements ScreenCapturer {
  constructor(private readonly log: (message: string) => void = (m) => console.warn(m)) {}

  async captureAll(): Promise<{ displays: DisplayInfo[]; images: Map<string, Buffer> }> {
    const all = screen.getAllDisplays()
    const displays: DisplayInfo[] = all.map((d) => ({
      id: String(d.id),
      bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
      scaleFactor: d.scaleFactor
    }))
    const thumbnailSize = {
      width: Math.max(1, ...all.map((d) => Math.round(d.size.width * d.scaleFactor))),
      height: Math.max(1, ...all.map((d) => Math.round(d.size.height * d.scaleFactor)))
    }
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
    const match = matchSources(
      displays.map((d) => d.id),
      sources.map((s) => ({ display_id: s.display_id, empty: s.thumbnail.isEmpty() }))
    )
    if (match.empty.length > 0) this.log(`capture: empty image for display(s) ${match.empty.join(', ')}`)
    if (match.unmatched.length > 0 || match.pairs.length + match.empty.length < displays.length) {
      this.log(
        `capture: ${displays.length} display(s), ${sources.length} source(s) ` +
          `[${sources.map((s) => JSON.stringify(s.display_id)).join(', ')}], ${match.pairs.length} paired`
      )
    }
    const images = new Map<string, Buffer>()
    for (const [id, j] of match.pairs) images.set(id, sources[j]!.thumbnail.toPNG())
    return { displays: displays.filter((d) => images.has(d.id)), images }
  }
}
