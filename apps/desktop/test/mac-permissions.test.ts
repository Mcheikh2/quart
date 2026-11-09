import { describe, expect, it, vi } from 'vitest'
import { checkMacPermissions, macSettingsUrl, missingMacPermissions } from '../src/main/os/mac-permissions'

const prefs = (screen: string, trusted: boolean) => ({
  getMediaAccessStatus: vi.fn((_t: 'screen') => screen),
  isTrustedAccessibilityClient: vi.fn((_prompt: boolean) => trusted),
})

describe('checkMacPermissions', () => {
  it('is n/a on Windows and never asks the system', () => {
    const sp = prefs('denied', false)
    expect(checkMacPermissions({ platform: 'win32', systemPreferences: sp })).toEqual({ screen: 'n/a', input: 'n/a' })
    expect(sp.getMediaAccessStatus).not.toHaveBeenCalled()
    expect(sp.isTrustedAccessibilityClient).not.toHaveBeenCalled()
  })

  it('is n/a on Linux', () => {
    expect(checkMacPermissions({ platform: 'linux', systemPreferences: prefs('granted', true) })).toEqual({
      screen: 'n/a',
      input: 'n/a',
    })
  })

  it('reports granted screen and input on a Mac, without prompting', () => {
    const sp = prefs('granted', true)
    expect(checkMacPermissions({ platform: 'darwin', systemPreferences: sp })).toEqual({ screen: 'granted', input: true })
    expect(sp.isTrustedAccessibilityClient).toHaveBeenCalledWith(false)
  })

  it('reports denied and not-determined screen status; folds restricted and unknown into denied', () => {
    const s = (v: string) => checkMacPermissions({ platform: 'darwin', systemPreferences: prefs(v, false) })
    expect(s('denied')).toEqual({ screen: 'denied', input: false })
    expect(s('not-determined')).toEqual({ screen: 'not-determined', input: false })
    expect(s('restricted').screen).toBe('denied')
    expect(s('unknown').screen).toBe('denied')
  })
})

describe('missingMacPermissions', () => {
  it('is empty when n/a or granted, and names what is missing otherwise', () => {
    expect(missingMacPermissions({ screen: 'n/a', input: 'n/a' })).toEqual([])
    expect(missingMacPermissions({ screen: 'granted', input: true })).toEqual([])
    expect(missingMacPermissions({ screen: 'denied', input: true })).toEqual(['screen'])
    expect(missingMacPermissions({ screen: 'granted', input: false })).toEqual(['input'])
    expect(missingMacPermissions({ screen: 'not-determined', input: false })).toEqual(['screen', 'input'])
  })
})

describe('macSettingsUrl', () => {
  it('deep-links to the right System Settings pane', () => {
    expect(macSettingsUrl('screen')).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    expect(macSettingsUrl('input')).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
  })
})
