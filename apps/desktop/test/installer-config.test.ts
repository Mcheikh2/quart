import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The Windows installer's safety settings, read from the files electron-builder reads.
 *
 * - The install folder can't be chosen: the uninstaller (and every update) removes the install
 *   folder recursively, and electron-builder adds "\Quart" to a chosen folder only when the path
 *   doesn't already contain "quart" anywhere (case-insensitive), so a folder like
 *   C:\Users\Jacquart\Documents would be deleted on uninstall.
 * - Per user only: an all-users install puts the app's data and the installer's copy where the
 *   per-user cleanup doesn't look.
 * - electron-builder's own app-data removal is off: it also deletes %APPDATA%\<productName>,
 *   i.e. %APPDATA%\Quart, which isn't ours. build/installer.nsh removes only @quart\desktop.
 */
const dir = join(__dirname, '..')
const yml = readFileSync(join(dir, 'electron-builder.yml'), 'utf8')
const nsh = readFileSync(join(dir, 'build', 'installer.nsh'), 'utf8')

/** The `key: value` lines of one top-level section of the YAML file. */
function section(name: string): Record<string, string> {
  const lines = yml.split(/\r?\n/)
  const start = lines.findIndex((l) => l === `${name}:`)
  if (start < 0) return {}
  const out: Record<string, string> = {}
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break
    const m = /^ {2}(\w+):\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]!] = m[2]!
  }
  return out
}

describe('Windows installer configuration', () => {
  it('installs per user, into its own fixed folder, with the assisted installer', () => {
    const nsis = section('nsis')
    expect(nsis['oneClick']).toBe('false')
    expect(nsis['perMachine']).toBe('false')
    expect(nsis['allowToChangeInstallationDirectory']).toBe('false')
    // the install-mode page never offers "Anyone who uses this computer"
    expect(nsh).toMatch(/!macro customInstallMode\s+StrCpy \$isForceCurrentInstall "1"/)
  })

  it("leaves electron-builder's app-data removal off and removes only Quart's own folders", () => {
    expect(section('nsis')['deleteAppDataOnUninstall']).toBe('false')
    expect(nsh).toContain('RMDir /r "$APPDATA\\@quart\\desktop"')
    expect(nsh).toContain('RMDir "$APPDATA\\@quart"')
    expect(nsh).not.toMatch(/\$APPDATA\\Quart\b/)
    expect(nsh).toContain('${APP_INSTALLER_STORE_FILE}')
    expect(nsh).not.toContain('@quartdesktop-updater')
  })

  it('runs the native-binary gate after packing', () => {
    expect(yml).toMatch(/^afterPack: build\/after-pack\.cjs$/m)
  })
})
