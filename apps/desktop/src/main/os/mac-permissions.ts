/** The part of Electron's `systemPreferences` this module reads. */
export interface SystemPreferencesLike {
  getMediaAccessStatus(type: 'screen'): string
  isTrustedAccessibilityClient(prompt: boolean): boolean
}

export interface MacPermissions {
  /** Screen Recording (needed for screenshots and window titles). */
  screen: 'granted' | 'denied' | 'not-determined' | 'n/a'
  /** Accessibility / input monitoring (needed to count keyboard and mouse activity). */
  input: boolean | 'n/a'
}

export type MacPermissionKind = 'screen' | 'input'

/**
 * What macOS lets this app do. Anywhere but macOS both are `'n/a'` and the system is never asked.
 * It never prompts (`isTrustedAccessibilityClient(false)`): prompting is a separate, deliberate step.
 */
export function checkMacPermissions(deps: {
  platform: NodeJS.Platform
  systemPreferences: SystemPreferencesLike
}): MacPermissions {
  if (deps.platform !== 'darwin') return { screen: 'n/a', input: 'n/a' }
  const raw = deps.systemPreferences.getMediaAccessStatus('screen')
  // Electron also reports 'restricted' (parental/MDM) and 'unknown': neither lets us capture.
  const screen = raw === 'granted' || raw === 'not-determined' ? raw : 'denied'
  return { screen, input: deps.systemPreferences.isTrustedAccessibilityClient(false) }
}

/** The permissions that stand in the way of tracking (empty on Windows). */
export function missingMacPermissions(p: MacPermissions): MacPermissionKind[] {
  const out: MacPermissionKind[] = []
  if (p.screen !== 'n/a' && p.screen !== 'granted') out.push('screen')
  if (p.input === false) out.push('input')
  return out
}

/** The System Settings pane where a person grants the permission. */
export function macSettingsUrl(kind: MacPermissionKind): string {
  const pane = kind === 'screen' ? 'Privacy_ScreenCapture' : 'Privacy_Accessibility'
  return `x-apple.systempreferences:com.apple.preference.security?${pane}`
}
