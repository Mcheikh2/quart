import { describe, expect, it } from 'vitest'
import { secureWebPreferences } from '../src/main/windows/web-preferences'

describe('renderer web preferences', () => {
  it('a packaged build can never open DevTools; development can', () => {
    expect(secureWebPreferences({}, { preload: '/p.cjs', packaged: true }).devTools).toBe(false)
    expect(secureWebPreferences({}, { preload: '/p.cjs', packaged: false }).devTools).toBe(true)
  })

  it('the security settings win over anything a caller passes', () => {
    const prefs = secureWebPreferences(
      { devTools: true, contextIsolation: false, nodeIntegration: true, sandbox: false, preload: '/evil.js', spellcheck: false },
      { preload: '/p.cjs', packaged: true },
    )
    expect(prefs).toEqual({
      spellcheck: false,
      preload: '/p.cjs',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false,
    })
  })
})
