import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The Windows installer's safety settings, read from the files Tauri reads.
 *
 * - Per user only: an all-users install puts the app where the per-user cleanup doesn't look.
 * - Tauri lets the person pick the install folder, and its uninstaller removes the files it knows
 *   by name, then the folder only when it is empty. The hooks keep to that: a folder like
 *   C:\Users\Jacquart\Documents must never be deleted on uninstall.
 * - The hooks remove Quart's own data folders, spelled out, as the uninstaller's box says: ticked
 *   beforehand, but not when Quart is replaced by another version: changes not sent yet would be lost.
 * - Microsoft's set-up of WebView2, for a computer without it, travels in the installer. Tauri's
 *   default fetches it over plain http and runs what comes.
 */
const app = join(import.meta.dirname, '..', 'app')
const config = JSON.parse(readFileSync(join(app, 'tauri.conf.json'), 'utf8')) as {
  identifier: string
  productName: string
  mainBinaryName: string
  bundle: { targets: string[]; publisher: string; windows: { webviewInstallMode: unknown; nsis: Record<string, unknown> } }
}
const nsis = config.bundle.windows.nsis
const bytes = readFileSync(join(app, String(nsis['installerHooks'])))
const nsh = bytes.toString('utf8')
/** The hooks without their comments, one instruction per line. */
const code = nsh.split(/\r?\n/).filter((l) => !/^\s*;/.test(l)).map((l) => l.trim()).join('\n')

const macro = (name: string) => new RegExp(`!macro ${name}\\b[^\\n]*\\n([\\s\\S]*?)\\n!macroend`).exec(code)?.[1] ?? ''

describe('Windows installer configuration', () => {
  it('installs per user, with the only installer that has these hooks', () => {
    expect(nsis['installMode']).toBe('currentUser')
    expect(config.bundle.targets).toEqual(['nsis'])
    expect(nsis['languages']).toEqual(['English', 'French'])
    // NSIS reads the French messages wrong without the mark.
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
  })

  it("brings Microsoft's set-up of WebView2 along", () => {
    expect(config.bundle.windows.webviewInstallMode).toEqual({ type: 'embedBootstrapper' })
  })

  it('refuses to report success without the app and its uninstaller', () => {
    const post = macro('NSIS_HOOK_POSTINSTALL')
    expect(post).toMatch(/^\$\{IfNot\} \$\{FileExists\} "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe"\n\$\{OrIfNot\} \$\{FileExists\} "\$INSTDIR\\uninstall\.exe"/)
    expect(post).toMatch(/quartFail "Quart could not be installed completely.*Quart n'a pas pu être installé entièrement.*"\nQuit\n/)
    expect(macro('quartFail')).toMatch(/MessageBox .* \/SD IDOK\nSetErrorLevel 2/)
  })

  it("removes only Quart's own folders, spelled out, and never the install folder", () => {
    expect(config.identifier).toBe('com.quart.desktop')
    const removed = [...code.matchAll(/^(?:RMDir|!insertmacro quartRemoveData) (.*)$/gim)].map((m) => m[1])
    expect(removed).toEqual(['/r "${folder}"', '"$APPDATA\\com.quart.desktop"', '"$LOCALAPPDATA\\com.quart.desktop"'])
    expect(code).not.toMatch(/\$(LOCAL)?APPDATA\\Quart\b/)
    expect(code).not.toMatch(/^Delete /m)
  })

  it('deletes the data by default, and says so in the box, but not when a newer version takes over', () => {
    // The old version removed first by a newer installer is uninstall.exe run where it is.
    const byDefault = '${If} $EXEFILE != "uninstall.exe"\nStrCpy $DeleteAppDataCheckboxState 1\n${EndIf}'
    expect(macro('quartDeleteDataByDefault')).toBe(byDefault)
    // Before the page is shown, and with /S, which shows none.
    expect(macro('MUI_UNPAGE_CONFIRM')).toMatch(/^Function un\.quartInit\n!insertmacro quartDeleteDataByDefault\nFunctionEnd\n/)
    expect(code).toMatch(/^!define MUI_CUSTOMFUNCTION_UNGUIINIT un\.quartInit$/m)
    expect(macro('NSIS_HOOK_PREUNINSTALL')).toBe('${If} ${Silent}\n!insertmacro quartDeleteDataByDefault\n${EndIf}')
    expect(code.match(/StrCpy \$DeleteAppDataCheckboxState/g)).toHaveLength(1)
  })

  it('keeps the data when the box is not ticked, and during an update', () => {
    const post = macro('NSIS_HOOK_POSTUNINSTALL')
    const block = /^\$\{If\} \$UpdateMode <> 1\n\$\{AndIf\} \$DeleteAppDataCheckboxState = 1\n([\s\S]*?)\n\$\{EndIf\}/.exec(post)?.[1] ?? ''
    expect(block.match(/quartRemoveData/g)).toHaveLength(2)
    expect(block).not.toMatch(/\$\{(If|EndIf)/)
    expect(post.replace(block, '')).not.toMatch(/quartRemoveData|DeleteRegKey|RMDir/)
  })
})
