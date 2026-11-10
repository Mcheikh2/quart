import { describe, expect, it, vi } from 'vitest'
import { checkGetWindows, type GetWindowsProbe } from '../scripts/smoke-native'

function probe(over: Partial<GetWindowsProbe> = {}): GetWindowsProbe & { activeWindow: ReturnType<typeof vi.fn> } {
  const activeWindow = vi.fn(async () => undefined)
  return {
    platform: 'win32',
    arch: 'x64',
    load: async () => ({ activeWindow }),
    bindingDirs: () => ['napi-6-darwin-unknown-x64', 'napi-9-win32-unknown-x64'],
    loadBinding: () => ({ getActiveWindow() {}, getOpenWindows() {} }),
    activeWindow,
    ...over,
  }
}

describe('--smoke: get-windows', () => {
  it('passes on Windows when the binding loads, even with no foreground window (locked session, build agent)', async () => {
    const p = probe()
    await expect(checkGetWindows(p)).resolves.toBeUndefined()
    expect(p.activeWindow).toHaveBeenCalledWith({ accessibilityPermission: false, screenRecordingPermission: false })
  })

  it("fails on Windows without this architecture's binding, where get-windows would silently find no window", async () => {
    await expect(checkGetWindows(probe({ bindingDirs: () => ['napi-6-darwin-unknown-x64'] }))).rejects.toThrow(
      /no get-windows binding for win32-x64/,
    )
    await expect(checkGetWindows(probe({ bindingDirs: () => { throw new Error('ENOENT') } }))).rejects.toThrow(
      /no get-windows binding/,
    )
    await expect(checkGetWindows(probe({ arch: 'arm64' }))).rejects.toThrow(/win32-arm64/)
  })

  it('fails on Windows when the binding is there but does not load', async () => {
    await expect(checkGetWindows(probe({ loadBinding: () => ({}) }))).rejects.toThrow(/does not load/)
    await expect(
      checkGetWindows(probe({ loadBinding: () => { throw new Error('not a valid Win32 application') } })),
    ).rejects.toThrow(/Win32/)
  })

  it('on macOS only loads the module: asking for the active window could bring up the Accessibility prompt', async () => {
    const p = probe({ platform: 'darwin', arch: 'arm64', bindingDirs: () => [] })
    await expect(checkGetWindows(p)).resolves.toBeUndefined()
    expect(p.activeWindow).not.toHaveBeenCalled()
  })
})
