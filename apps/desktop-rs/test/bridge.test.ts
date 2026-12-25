import { beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn())
const listen = vi.hoisted(() => vi.fn())
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen }))

import { appBridge } from '../ui/src/bridge'
import { makeView } from './fixtures/view'

const tick = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(undefined)
  listen.mockReset()
})

describe('the bridge to the app', () => {
  it('sends each command its arguments as one list, so an extra or a missing one is refused', async () => {
    await appBridge.start('p', null)
    await appBridge.setServerUrl(null)
    await appBridge.signIn()
    expect(invoke.mock.calls).toEqual([
      ['start', { args: ['p', null] }],
      ['set_server_url', { args: [null] }],
      ['sign_in', { args: [] }],
    ])
  })

  it('asks for the view only once it listens, so no change is missed in between', async () => {
    let started!: (off: () => void) => void
    listen.mockReturnValue(new Promise((r) => (started = r)))
    const seen: unknown[] = []
    const off = appBridge.onView((v) => seen.push(v))
    const view = appBridge.getView()
    await tick()
    expect(invoke).not.toHaveBeenCalled()

    const unlisten = vi.fn()
    started(unlisten)
    await view
    expect(invoke).toHaveBeenCalledWith('get_view', { args: [] })
    expect(listen.mock.calls[0]![0]).toBe('quart:view')
    const pushed = makeView({ pending: 2 })
    ;(listen.mock.calls[0]![1] as (e: unknown) => void)({ payload: pushed })
    expect(seen).toEqual([pushed])

    off()
    await tick()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it('a window that cannot listen has no view: it shows that the app could not start', async () => {
    listen.mockReturnValue(Promise.reject(new Error('refused')))
    appBridge.onView(() => undefined)()
    await expect(appBridge.getView()).rejects.toThrow('refused')
  })
})
