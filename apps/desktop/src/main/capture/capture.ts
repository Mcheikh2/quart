import { desktopCapturer, screen } from 'electron'
import type { DisplayInfo } from './composite'

export interface ScreenCapturer {
  captureAll(): Promise<{ displays: DisplayInfo[]; images: Map<string, Buffer /* PNG */> }>
}

/** Thin Electron adapter (needs a running app, so not unit-tested). Logic lives elsewhere. */
export class ElectronScreenCapturer implements ScreenCapturer {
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
    const images = new Map<string, Buffer>()
    for (const s of sources) {
      if (!displays.some((d) => d.id === s.display_id)) continue
      if (s.thumbnail.isEmpty()) continue
      images.set(s.display_id, s.thumbnail.toPNG())
    }
    return { displays: displays.filter((d) => images.has(d.id)), images }
  }
}
