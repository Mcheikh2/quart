/**
 * Whether the Windows taskbar is dark, for the tray icon variant.
 *
 * Electron's `nativeTheme.shouldUseDarkColorsForSystemIntegratedUI` is read once: on the
 * walkthrough PC (Electron 45, Windows 11) it never changed while the app ran, whether the taskbar
 * mode alone or both modes were switched, so the tray kept a white icon on a light taskbar. The
 * value is in the registry (`SystemUsesLightTheme`), and Windows broadcasts WM_SETTINGCHANGE when
 * it changes, so index.ts re-reads it here on that message.
 */
import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

export const TASKBAR_THEME_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'

export type RunFile = (file: string, args: string[]) => Promise<{ stdout: string }>

const execFileAsync = promisify(execFile)
const runReg: RunFile = (file, args) => execFileAsync(file, args, { windowsHide: true, timeout: 5000 })

/** `reg query … /v SystemUsesLightTheme` output: true for a dark taskbar, null when unreadable. */
export function parseTaskbarDark(regOutput: string): boolean | null {
  const m = /SystemUsesLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(regOutput)
  if (!m) return null
  const value = Number.parseInt(m[1]!, 16)
  if (value === 0) return true
  if (value === 1) return false
  return null
}

/**
 * reg.exe by its full path: a bare "reg" is also looked for in the current folder, which may be
 * a user-writable one such as Downloads.
 */
function regExe(): string {
  return win32.join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'reg.exe')
}

/** Never throws: null means "keep what you had". */
export async function readTaskbarDark(run: RunFile = runReg): Promise<boolean | null> {
  try {
    const { stdout } = await run(regExe(), ['query', TASKBAR_THEME_KEY, '/v', 'SystemUsesLightTheme'])
    return parseTaskbarDark(stdout)
  } catch {
    return null
  }
}
