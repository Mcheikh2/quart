import { describe, expect, it, vi } from 'vitest'
import { parseTaskbarDark, readTaskbarDark, TASKBAR_THEME_KEY } from '../src/main/os/taskbar-theme'

const regOutput = (value: string) =>
  `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize\r\n    SystemUsesLightTheme    REG_DWORD    ${value}\r\n\r\n`

describe('taskbar theme (Windows)', () => {
  it('reads the taskbar mode from reg.exe output: 0 is a dark taskbar, 1 a light one', () => {
    expect(parseTaskbarDark(regOutput('0x0'))).toBe(true)
    expect(parseTaskbarDark(regOutput('0x1'))).toBe(false)
  })

  it('anything else is unknown, so the caller keeps what it had', () => {
    expect(parseTaskbarDark('')).toBeNull()
    expect(parseTaskbarDark('ERROR: The system was unable to find the specified registry key or value.')).toBeNull()
    expect(parseTaskbarDark(regOutput('0x2'))).toBeNull()
  })

  it('asks reg.exe, by its full path, for that one value, and a failure gives null instead of throwing', async () => {
    const saved = process.env['SystemRoot']
    process.env['SystemRoot'] = 'C:\\Windows'
    const run = vi.fn(async () => ({ stdout: regOutput('0x1') }))
    try {
      expect(await readTaskbarDark(run)).toBe(false)
    } finally {
      if (saved === undefined) delete process.env['SystemRoot']
      else process.env['SystemRoot'] = saved
    }
    // never a bare "reg", which Windows would also look for in the current folder
    expect(run).toHaveBeenCalledWith('C:\\Windows\\System32\\reg.exe', ['query', TASKBAR_THEME_KEY, '/v', 'SystemUsesLightTheme'])
    expect(TASKBAR_THEME_KEY.split('\\')).toEqual(['HKCU', 'Software', 'Microsoft', 'Windows', 'CurrentVersion', 'Themes', 'Personalize'])
    expect(await readTaskbarDark(async () => { throw new Error('reg failed') })).toBeNull()
  })
})
