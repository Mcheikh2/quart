import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * The native binaries the Windows app needs must be installed where electron-builder collects
 * them (apps/desktop/node_modules). Both failed silently in the walkthrough's packaged build:
 * sharp could not load (no screenshots), and get-windows fell back to a stub that never finds a
 * window (no app usage), because pnpm never ran its install script, which fetches the binding.
 * This checks the development install; build/after-pack.cjs checks what the installer ships.
 */
const app = join(__dirname, '..')
const modules = join(app, 'node_modules')
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>

describe.runIf(process.platform === 'win32' && process.arch === 'x64')('Windows native dependencies', () => {
  it("sharp's Windows binary is a direct dependency, at exactly the version the installed sharp expects", () => {
    const pkg = readJson(join(app, 'package.json')) as {
      dependencies: Record<string, string>
      optionalDependencies: Record<string, string>
    }
    // Both pinned exactly, so a bump has to touch both lines.
    expect(pkg.dependencies['sharp']).toMatch(/^\d+\.\d+\.\d+$/)
    expect(pkg.optionalDependencies['@img/sharp-win32-x64']).toBe(pkg.dependencies['sharp'])

    // What is installed, not what is asked for: the binary must be the one this sharp loads.
    const sharp = readJson(join(modules, 'sharp', 'package.json')) as {
      version: string
      optionalDependencies: Record<string, string>
    }
    const binary = readJson(join(modules, '@img', 'sharp-win32-x64', 'package.json')) as { version: string }
    expect(sharp.version).toBe(pkg.dependencies['sharp'])
    expect(binary.version).toBe(sharp.optionalDependencies['@img/sharp-win32-x64'])
  })

  it('get-windows has its Windows binding (pnpm must run its install script)', () => {
    const binding = join(modules, 'get-windows', 'lib', 'binding')
    const found = existsSync(binding) ? readdirSync(binding).filter((d) => /^napi-\d+-win32-unknown-x64$/.test(d)) : []
    expect(found.length).toBeGreaterThan(0)
    expect(existsSync(join(binding, found[0] ?? '-', 'node-get-windows.node'))).toBe(true)
  })
})
