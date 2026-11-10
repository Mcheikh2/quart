// Runs inside Electron main (`electron . --smoke`, or the packaged `Quart.exe --smoke`, which
// build/after-pack.cjs runs on every Windows build): proves the native modules load.
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

interface GetWindowsModule {
  activeWindow(options: { accessibilityPermission: boolean; screenRecordingPermission: boolean }): Promise<unknown>
}

/** What the get-windows check needs, so it is tested without the real module. */
export interface GetWindowsProbe {
  platform: NodeJS.Platform
  arch: string
  load(): Promise<GetWindowsModule>
  /** The folders in get-windows/lib/binding. */
  bindingDirs(): string[]
  /** Loads `node-get-windows.node` from one of them. */
  loadBinding(dir: string): unknown
}

/**
 * Windows: get-windows doesn't fail without its native binding, it just never finds a window,
 * so the binding itself must be there and load. Asking for the active window may then answer
 * nothing (a locked session, a build agent): that is fine.
 * macOS: only the module is loaded. Asking for the active window could bring up the
 * Accessibility prompt; the afterPack gate checks the helper binary is packaged.
 */
export async function checkGetWindows(p: GetWindowsProbe): Promise<void> {
  const mod = await p.load()
  if (p.platform === 'darwin') return
  if (p.platform === 'win32') {
    const want = new RegExp(`^napi-\\d+-win32-unknown-${p.arch}$`)
    let dirs: string[] = []
    try {
      dirs = p.bindingDirs()
    } catch {
      dirs = []
    }
    const dir = dirs.find((d) => want.test(d))
    if (!dir) throw new Error(`no get-windows binding for win32-${p.arch}: it would find no window, ever`)
    const binding = p.loadBinding(dir) as { getActiveWindow?: unknown } | null
    if (typeof binding?.getActiveWindow !== 'function') throw new Error('the get-windows binding does not load')
  }
  await mod.activeWindow({ accessibilityPermission: false, screenRecordingPermission: false })
}

function realGetWindowsProbe(): GetWindowsProbe {
  const bindingRoot = () => join(dirname(fileURLToPath(import.meta.resolve('get-windows'))), 'lib', 'binding')
  return {
    platform: process.platform,
    arch: process.arch,
    load: () => import('get-windows') as unknown as Promise<GetWindowsModule>,
    bindingDirs: () => readdirSync(bindingRoot()),
    loadBinding: (dir) => createRequire(import.meta.url)(join(bindingRoot(), dir, 'node-get-windows.node')),
  }
}

export async function runSmoke(): Promise<number> {
  const checks: Array<[string, () => Promise<unknown>]> = [
    ['uiohook', () => import('uiohook-napi')],
    ['get-windows', () => checkGetWindows(realGetWindowsProbe())],
    [
      'sharp',
      async () => {
        const { default: sharp } = await import('sharp')
        const buf = await sharp({
          create: { width: 8, height: 8, channels: 3, background: '#1b2430' }
        })
          .blur(1)
          .webp()
          .toBuffer()
        if (buf.length === 0) throw new Error('empty webp output')
      }
    ]
  ]
  for (const [name, load] of checks) {
    try {
      await load()
    } catch (err) {
      console.error(`native FAIL: ${name}: ${err instanceof Error ? err.stack : String(err)}`)
      return 1
    }
  }
  console.log('native ok: uiohook, get-windows, sharp (node ' + process.versions.node + ', electron ' + process.versions.electron + ')')
  return 0
}
