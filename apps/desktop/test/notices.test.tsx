import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Notices } from '../src/renderer/src/screens/Notices'
import { makeView, notice } from './fixtures/view'

/** The folded line: the one button that expands. */
function foldedLine(html: string): { tag: string; text: string } {
  const m = /<button([^>]*aria-expanded="false"[^>]*)>(.*?)<\/button>/s.exec(html)
  if (!m) throw new Error('no folded line')
  return { tag: m[1]!, text: m[2]!.replace(/<[^>]+>/g, '') }
}

describe('Notices', () => {
  it('the folded line gives screen readers the count and every folded title', () => {
    const view = makeView({
      notices: [notice('capture_failed', 'Capture manquée'), notice('other_device', 'Suivi sur un autre appareil'), notice('dropped', '3 modifications refusées')],
    })
    const { tag, text } = foldedLine(renderToStaticMarkup(<Notices view={view} />))
    // No label replacing the content: its text is its accessible name.
    expect(tag).not.toMatch(/aria-label=/)
    expect(text).toContain('2 autres avis')
    expect(text).toContain('Suivi sur un autre appareil, Capture manquée')

    const en = foldedLine(renderToStaticMarkup(<Notices view={makeView({ locale: 'en', notices: [notice('dropped'), notice('signed_out', 'Session ended')] })} />))
    expect(en.text).toContain('1 more notice')
    expect(en.text).toContain('Session ended')
  })
})
