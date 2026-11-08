import { describe, expect, it } from 'vitest'
import { createGetWindowsSampler } from '../src/main/os/active-window'

const sampler = (win: unknown) => createGetWindowsSampler(async () => ({ activeWindow: async () => win as never }))

describe('active-window adapter', () => {
  const win = { title: 'Secret plan.docx', owner: { name: ' Word ', processId: 1, path: 'C:/apps/WINWORD.EXE' } }
  it('drops the title unless includeTitle', async () => {
    expect(await sampler(win).sample({ includeTitle: false })).toEqual({ app: 'Word', title: null })
    expect(await sampler(win).sample({ includeTitle: true })).toEqual({ app: 'Word', title: 'Secret plan.docx' })
  })
  it('falls back to the executable basename, then null', async () => {
    const w = { title: 't', owner: { name: '  ', processId: 1, path: ['C:', 'apps', 'WINWORD.EXE'].join(String.fromCharCode(92)) } }
    expect((await sampler(w).sample({ includeTitle: false }))!.app).toBe('WINWORD.EXE')
    expect(await sampler({ title: 't', owner: { name: '', processId: 1, path: '' } }).sample({ includeTitle: true })).toBeNull()
    expect(await sampler(undefined).sample({ includeTitle: true })).toBeNull()
  })
  it('returns null when the loader throws', async () => {
    const s = createGetWindowsSampler(async () => { throw new Error('x') })
    expect(await s.sample({ includeTitle: false })).toBeNull()
  })
})

describe('active-window permissions and title reads', () => {
  it('never reads the title when includeTitle is false, and requests only what it needs', async () => {
    const win = {
      owner: { name: 'Word', processId: 1, path: '' },
      get title(): string {
        throw new Error('title was read')
      },
    }
    const seen: unknown[] = []
    const s = createGetWindowsSampler(async () => ({
      activeWindow: async (o) => (seen.push(o), win as never),
    }))
    expect(await s.sample({ includeTitle: false })).toEqual({ app: 'Word', title: null })
    expect(seen[0]).toEqual({ screenRecordingPermission: false, accessibilityPermission: false })
    await s.sample({ includeTitle: true }).catch(() => {})
    expect(seen[1]).toEqual({ screenRecordingPermission: true, accessibilityPermission: false })
  })
})
