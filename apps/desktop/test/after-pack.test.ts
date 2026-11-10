import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

const { missingNativeBinaries } = createRequire(import.meta.url)('../build/after-pack.cjs') as {
  missingNativeBinaries(paths: readonly string[], platform: string, arch: string): string[]
}

/** app.asar.unpacked/node_modules of a good Windows x64 build (the 10 November one). */
const WIN_X64 = [
  'sharp/package.json',
  'sharp/lib/sharp.js',
  '@img/colour/package.json',
  '@img/sharp-win32-x64/package.json',
  '@img/sharp-win32-x64/lib/sharp-win32-x64-0.35.5.node',
  '@img/sharp-win32-x64/lib/libvips-42.dll',
  '@img/sharp-win32-x64/lib/libvips-cpp-8.18.7.dll',
  'get-windows/package.json',
  'get-windows/lib/binding/napi-6-darwin-unknown-x64/node-active-win.node',
  'get-windows/lib/binding/napi-9-win32-unknown-x64/node-get-windows.node',
  'uiohook-napi/package.json',
  'uiohook-napi/prebuilds/darwin-arm64/uiohook-napi.node',
  'uiohook-napi/prebuilds/win32-x64/uiohook-napi.node',
]

const MAC_ARM64 = [
  'sharp/package.json',
  '@img/sharp-darwin-arm64/lib/sharp-darwin-arm64-0.35.5.node',
  '@img/sharp-libvips-darwin-arm64/lib/libvips-cpp.8.18.7.dylib',
  'get-windows/main',
  'uiohook-napi/prebuilds/darwin-arm64/uiohook-napi.node',
]

describe('afterPack native-binary gate', () => {
  it('a complete Windows x64 build passes', () => {
    expect(missingNativeBinaries(WIN_X64, 'win32', 'x64')).toEqual([])
  })

  it("names each missing binary: sharp's Windows build, its libvips, the get-windows binding, the input hook", () => {
    const without = (re: RegExp) => WIN_X64.filter((p) => !re.test(p))
    expect(missingNativeBinaries(without(/^@img\/sharp-win32-x64\//), 'win32', 'x64')).toEqual([
      '@img/sharp-win32-x64 binary',
      '@img/sharp-win32-x64 libvips',
    ])
    expect(missingNativeBinaries(without(/napi-9-win32/), 'win32', 'x64')).toEqual(['get-windows binding (win32-x64)'])
    expect(missingNativeBinaries(without(/prebuilds\/win32-x64/), 'win32', 'x64')).toEqual(['uiohook-napi (win32-x64)'])
    expect(missingNativeBinaries(without(/^sharp\//), 'win32', 'x64')).toEqual(['sharp (JavaScript)'])
  })

  it("another platform's binaries don't count", () => {
    const macOnly = WIN_X64.filter((p) => !p.includes('win32'))
    expect(missingNativeBinaries(macOnly, 'win32', 'x64')).toHaveLength(4)
    expect(missingNativeBinaries(WIN_X64, 'win32', 'arm64')).toEqual([
      '@img/sharp-win32-arm64 binary',
      '@img/sharp-win32-arm64 libvips',
      'get-windows binding (win32-arm64)',
      'uiohook-napi (win32-arm64)',
    ])
  })

  it('macOS needs sharp and its separate libvips package per architecture, the get-windows helper and the hook', () => {
    expect(missingNativeBinaries(MAC_ARM64, 'darwin', 'arm64')).toEqual([])
    expect(missingNativeBinaries(MAC_ARM64.filter((p) => !p.includes('libvips')), 'darwin', 'arm64')).toEqual([
      '@img/sharp-libvips-darwin-arm64',
    ])
    // a universal build needs both architectures
    expect(missingNativeBinaries(MAC_ARM64, 'darwin', 'universal')).toEqual([
      '@img/sharp-darwin-x64 binary',
      '@img/sharp-libvips-darwin-x64',
      'uiohook-napi (darwin-x64)',
    ])
  })

  it('an unknown platform is refused rather than passed', () => {
    expect(missingNativeBinaries(WIN_X64, 'linux', 'x64')).toEqual(['no native-binary list for linux-x64'])
  })
})
