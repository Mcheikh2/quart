import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The native binaries the Windows app needs must be installed where electron-builder collects
 * them (apps/desktop/node_modules). Both failed silently in the walkthrough's packaged build:
 * sharp could not load (no screenshots), and get-windows fell back to a stub that never finds a
 * window (no app usage), because pnpm never ran its install script, which fetches the binding.
 */
const app = join(__dirname, '..')
const modules = join(app, 'node_modules')

describe.runIf(process.platform === 'win32' && process.arch === 'x64')('Windows native dependencies', () => {
  it("sharp's Windows binary is a direct dependency of the app, so the installer ships it", () => {
    const pkg = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    const sharp = (pkg.dependencies?.['sharp'] ?? '').replace(/^\D*/, '')
    expect(pkg.optionalDependencies?.['@img/sharp-win32-x64']).toBe(sharp)
    expect(existsSync(join(modules, '@img', 'sharp-win32-x64', 'package.json'))).toBe(true)
  })

  it('get-windows has its Windows binding (pnpm must run its install script)', () => {
    const binding = join(modules, 'get-windows', 'lib', 'binding')
    const found = existsSync(binding) ? readdirSync(binding).filter((d) => d.includes('win32') && d.includes('x64')) : []
    expect(found.length).toBeGreaterThan(0)
  })
})
