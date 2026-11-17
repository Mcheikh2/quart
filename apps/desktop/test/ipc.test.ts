import { describe, expect, it, vi } from 'vitest'
import { BridgeArgError, parseBridgeArgs, registerIpc, type IpcEventLike } from '../src/main/ipc'
import { BRIDGE_COMMANDS, commandChannel, type BridgeHandlers } from '../src/shared/bridge'

const ID = '44444444-4444-4444-8444-444444444444'

describe('bridge argument validators', () => {
  it('accept the exact arguments of every command', () => {
    expect(parseBridgeArgs('getView', [])).toEqual([])
    expect(parseBridgeArgs('signIn', [])).toEqual([])
    expect(parseBridgeArgs('signOut', [])).toEqual([])
    expect(parseBridgeArgs('start', [ID, null])).toEqual([ID, null])
    expect(parseBridgeArgs('start', [ID, ID])).toEqual([ID, ID])
    expect(parseBridgeArgs('stop', [])).toEqual([])
    expect(parseBridgeArgs('switchTo', [ID, null])).toEqual([ID, null])
    for (const c of ['keep', 'discard_continue', 'discard_stop'] as const) {
      expect(parseBridgeArgs('resolveIdle', [c])).toEqual([c])
    }
    expect(parseBridgeArgs('deleteScreenshot', [ID])).toEqual([ID])
    expect(parseBridgeArgs('setLocale', ['fr'])).toEqual(['fr'])
    expect(parseBridgeArgs('dismissNotice', ['capture_failed'])).toEqual(['capture_failed'])
    expect(parseBridgeArgs('runNoticeAction', ['mac_permissions'])).toEqual(['mac_permissions'])
    expect(parseBridgeArgs('setServerUrl', ['https://quart.example.com'])).toEqual(['https://quart.example.com'])
    expect(parseBridgeArgs('setServerUrl', [null])).toEqual([null])
    expect(parseBridgeArgs('shotThumb', [ID])).toEqual([ID])
    expect(parseBridgeArgs('openWebDashboard', [])).toEqual([])
    expect(parseBridgeArgs('windowControl', ['minimize'])).toEqual(['minimize'])
    expect(parseBridgeArgs('windowControl', ['close'])).toEqual(['close'])
  })

  it('reject extra, missing, unknown and malformed arguments', () => {
    const bad: Array<[Parameters<typeof parseBridgeArgs>[0], unknown[]]> = [
      ['getView', [1]],
      ['signOut', [{}]],
      ['stop', [undefined]],
      ['signIn', ['sara@demo.quart']],
      ['signIn', [null]],
      ['signIn', ['sara@demo.quart', 'pw', 'extra']],
      ['signIn', ['sara@demo.quart', '']],
      ['signIn', [{ email: 'sara@demo.quart' }, 'pw']],
      ['signIn', ['x'.repeat(400), 'pw']],
      ['start', [ID]],
      ['start', [ID, undefined]],
      ['start', ['not-an-id', null]],
      ['start', [ID, null, 'x']],
      ['start', [{ projectId: ID, taskId: null }]],
      ['switchTo', [ID, 42]],
      ['resolveIdle', ['discard']],
      ['resolveIdle', ['keep', 'keep']],
      ['deleteScreenshot', ['../../etc']],
      ['deleteScreenshot', []],
      ['setLocale', ['de']],
      ['setLocale', [{ locale: 'fr' }]],
      ['dismissNotice', ['']],
      ['dismissNotice', ['x'.repeat(200)]],
      ['runNoticeAction', []],
      ['setServerUrl', []],
      ['setServerUrl', [42]],
      ['setServerUrl', ['https://a.example', 'x']],
      ['setServerUrl', ['https://' + 'a'.repeat(3000)]],
      ['shotThumb', ['../thumb']],
      ['shotThumb', []],
      ['openWebDashboard', ['https://evil.example']],
      ['windowControl', ['maximize']],
      ['windowControl', []],
      ['windowControl', [{ action: 'close' }]],
    ]
    for (const [cmd, args] of bad) {
      expect(() => parseBridgeArgs(cmd, args), `${cmd} ${JSON.stringify(args)}`).toThrow(BridgeArgError)
    }
  })
})

describe('registerIpc', () => {
  const handlers = (): BridgeHandlers => ({
    getView: vi.fn(async () => ({}) as never),
    signIn: vi.fn(async () => ({ ok: true as const })),
    signOut: vi.fn(async () => undefined),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    switchTo: vi.fn(async () => undefined),
    resolveIdle: vi.fn(async () => undefined),
    deleteScreenshot: vi.fn(async () => ({ ok: true as const })),
    setLocale: vi.fn(async () => undefined),
    dismissNotice: vi.fn(async () => undefined),
    runNoticeAction: vi.fn(async () => undefined),
    setServerUrl: vi.fn(async () => ({ ok: true as const })),
    shotThumb: vi.fn(async () => null),
    openWebDashboard: vi.fn(async () => undefined),
    windowControl: vi.fn(async () => undefined),
  })
  const fakeIpc = () => {
    const map = new Map<string, (e: IpcEventLike, ...a: unknown[]) => unknown>()
    return {
      map,
      handle: vi.fn((ch: string, fn: (e: IpcEventLike, ...a: unknown[]) => unknown) => {
        if (map.has(ch)) throw new Error(`second handler for ${ch}`)
        map.set(ch, fn)
      }),
      removeHandler: vi.fn((ch: string) => void map.delete(ch)),
    }
  }
  const trusted: IpcEventLike = { senderFrame: { url: 'http://localhost:5173/' } }
  const isTrusted = (e: IpcEventLike) => e.senderFrame?.url === 'http://localhost:5173/'

  it('registers one handler per command and forwards the validated arguments', async () => {
    const ipc = fakeIpc()
    const h = handlers()
    const off = registerIpc(ipc, h, isTrusted)
    expect([...ipc.map.keys()].sort()).toEqual(BRIDGE_COMMANDS.map(commandChannel).sort())

    await ipc.map.get(commandChannel('start'))!(trusted, ID, null)
    expect(h.start).toHaveBeenCalledWith(ID, null)
    await ipc.map.get(commandChannel('signIn'))!(trusted)
    expect(h.signIn).toHaveBeenCalledWith()
    await expect(ipc.map.get(commandChannel('signIn'))!(trusted, 'sara@demo.quart', 'pw')).rejects.toThrow(BridgeArgError)
    expect(h.signIn).toHaveBeenCalledTimes(1)

    off()
    expect(ipc.map.size).toBe(0)
  })

  it('refuses bad arguments and untrusted senders without calling the tracker', async () => {
    const ipc = fakeIpc()
    const h = handlers()
    registerIpc(ipc, h, isTrusted)
    await expect(ipc.map.get(commandChannel('start'))!(trusted, ID, null, 'extra')).rejects.toThrow(BridgeArgError)
    await expect(ipc.map.get(commandChannel('setLocale'))!(trusted, 'de')).rejects.toThrow(BridgeArgError)
    await expect(
      ipc.map.get(commandChannel('stop'))!({ senderFrame: { url: 'https://evil.example/' } }),
    ).rejects.toThrow(/sender/i)
    await expect(ipc.map.get(commandChannel('getView'))!({ senderFrame: null })).rejects.toThrow(/sender/i)
    expect(h.start).not.toHaveBeenCalled()
    expect(h.setLocale).not.toHaveBeenCalled()
    expect(h.stop).not.toHaveBeenCalled()
    expect(h.getView).not.toHaveBeenCalled()
  })
})
