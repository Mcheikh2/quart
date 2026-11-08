/** What `matchSources` needs of a desktopCapturer source. */
export interface SourceLike {
  display_id: string
  /** The thumbnail is empty (nothing was captured). */
  empty: boolean
}

export interface SourceMatch {
  /** [display id, index of its source], in display order. */
  pairs: Array<[string, number]>
  /** Displays whose source came back with an empty image. */
  empty: string[]
  /** Indexes of sources that could not be tied to a display. */
  unmatched: number[]
}

/**
 * Ties each display to its desktopCapturer source. By `display_id` first; Windows sometimes
 * leaves it empty or reports another id, so when the display and source counts are equal the
 * rest are paired in order (a single display with a single source always pairs). With
 * different counts nothing is guessed. Empty thumbnails are reported, never used.
 */
export function matchSources(displayIds: readonly string[], sources: readonly SourceLike[]): SourceMatch {
  const sourceFor = new Map<string, number>()
  const used = new Set<number>()
  displayIds.forEach((id) => {
    const i = sources.findIndex((s, j) => !used.has(j) && s.display_id !== '' && s.display_id === id)
    if (i >= 0) {
      sourceFor.set(id, i)
      used.add(i)
    }
  })
  if (displayIds.length === sources.length) {
    const freeSources = sources.map((_, j) => j).filter((j) => !used.has(j))
    const freeDisplays = displayIds.filter((id) => !sourceFor.has(id))
    freeDisplays.forEach((id, k) => {
      const j = freeSources[k]
      if (j === undefined) return
      sourceFor.set(id, j)
      used.add(j)
    })
  }
  const pairs: Array<[string, number]> = []
  const empty: string[] = []
  for (const id of displayIds) {
    const j = sourceFor.get(id)
    if (j === undefined) continue
    if (sources[j]!.empty) empty.push(id)
    else pairs.push([id, j])
  }
  const unmatched = sources.map((_, j) => j).filter((j) => !used.has(j))
  return { pairs, empty, unmatched }
}
