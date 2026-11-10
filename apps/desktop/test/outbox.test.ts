import * as fsp from 'node:fs/promises'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Outbox, removeWithRetry, type NewOutboxOp, type OutboxFs } from '../src/main/sync/outbox'

const E1 = '11111111-1111-4111-8111-111111111111'
const P1 = '22222222-2222-4222-8222-222222222222'

const entryOp = (id: string, startedAt = '2026-11-08T09:00:00.000Z'): NewOutboxOp => ({
  id,
  kind: 'entry',
  entryId: E1,
  body: { projectId: P1, taskId: null, startedAt, endedAt: null, source: 'desktop' },
})

let dir: string
let file: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quart-outbox-'))
  file = join(dir, 'outbox.json')
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('Outbox', () => {
  it('is FIFO, persists every change and defaults attempts and nextAttemptAt', async () => {
    const box = await Outbox.open(file)
    expect(box.size()).toBe(0)
    expect(box.head()).toBeUndefined()
    expect(box.corruptBackup).toBeNull()
    await box.enqueue(entryOp('a'))
    await box.enqueue(entryOp('b'))
    await box.enqueue({ kind: 'blocks', blocks: [] })
    expect(box.size()).toBe(3)
    expect(box.head()).toMatchObject({ id: 'a', attempts: 0, nextAttemptAt: new Date(0).toISOString() })
    const generated = box.list()[2]!.id
    expect(generated).toMatch(/^[0-9a-f-]{36}$/)

    const again = await Outbox.open(file)
    expect(again.list().map((o) => o.id)).toEqual(['a', 'b', generated])

    await again.ack('a')
    await again.reschedule('b', new Date('2026-11-08T10:00:05.000Z'))
    const third = await Outbox.open(file)
    expect(third.list().map((o) => o.id)).toEqual(['b', generated])
    expect(third.head()).toMatchObject({ id: 'b', attempts: 1, nextAttemptAt: '2026-11-08T10:00:05.000Z' })
    await third.ack('missing') // unknown ids are a no-op
    expect(third.size()).toBe(2)
  })

  it('concurrent changes are applied in call order, each one durable', async () => {
    const box = await Outbox.open(file)
    await Promise.all(['a', 'b', 'c', 'd'].map((id) => box.enqueue(entryOp(id))))
    expect(box.list().map((o) => o.id)).toEqual(['a', 'b', 'c', 'd'])
    expect((await Outbox.open(file)).list().map((o) => o.id)).toEqual(['a', 'b', 'c', 'd'])
  })

  it('edit rewrites the queue in one write', async () => {
    const box = await Outbox.open(file)
    await box.enqueue(entryOp('a'))
    await box.enqueue(entryOp('b'))
    await box.edit((ops) => [entryOp('z'), ...ops.slice(1)])
    expect((await Outbox.open(file)).list().map((o) => o.id)).toEqual(['z', 'b'])
  })

  it('refuses malformed and duplicate ops, so the file always loads again', async () => {
    const box = await Outbox.open(file)
    await box.enqueue(entryOp('a'))
    await expect(box.enqueue(entryOp('a'))).rejects.toThrow(/duplicate/i)
    await expect(box.enqueue({ kind: 'nope' } as unknown as NewOutboxOp)).rejects.toThrow()
    await expect(
      box.enqueue({ kind: 'screenshot', screenshotId: E1 } as unknown as NewOutboxOp),
    ).rejects.toThrow()
    expect(box.size()).toBe(1)
    const again = await Outbox.open(file)
    expect(again.corruptBackup).toBeNull()
    expect(again.size()).toBe(1)
  })

  it('the entries the server accepted are recorded with the ack and survive a reopen', async () => {
    const box = await Outbox.open(file)
    await box.enqueue(entryOp('a'))
    expect(box.isEntryAccepted(E1)).toBe(false)
    await box.ack('a', { acceptedEntryIds: [E1.toUpperCase()] })
    expect(box.size()).toBe(0)
    expect(box.isEntryAccepted(E1)).toBe(true)
    expect(box.isEntryAccepted(P1)).toBe(false)
    const again = await Outbox.open(file)
    expect(again.isEntryAccepted(E1)).toBe(true)
    expect(again.isEntryAccepted(E1.toUpperCase())).toBe(true)
    // edit records them in the same write too.
    await again.edit((ops) => ops, { acceptedEntryIds: [P1] })
    expect((await Outbox.open(file)).isEntryAccepted(P1)).toBe(true)
  })

  it('remembers the 500 most recently accepted entries', async () => {
    const box = await Outbox.open(file)
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    await box.ack('none', { acceptedEntryIds: Array.from({ length: 500 }, (_, n) => id(n)) })
    await box.ack('none', { acceptedEntryIds: [id(0)] }) // accepted again: now the most recent
    await box.ack('none', { acceptedEntryIds: [id(500)] })
    const again = await Outbox.open(file)
    expect(again.isEntryAccepted(id(0))).toBe(true)
    expect(again.isEntryAccepted(id(1))).toBe(false) // the oldest one went
    expect(again.isEntryAccepted(id(2))).toBe(true)
    expect(again.isEntryAccepted(id(500))).toBe(true)
  })

  it('a file written before accepted entries were tracked still loads', async () => {
    await writeFile(file, '{"version":1,"ops":[]}')
    const box = await Outbox.open(file)
    expect(box.corruptBackup).toBeNull()
    expect(box.isEntryAccepted(E1)).toBe(false)
  })

  it('ops handed out cannot be mutated behind the outbox', async () => {
    const box = await Outbox.open(file)
    const op = entryOp('a')
    await box.enqueue(op)
    ;(op as { entryId: string }).entryId = 'changed'
    const head = box.head()!
    expect(head.kind === 'entry' && head.entryId).toBe(E1)
    expect(() => {
      ;(head as { attempts: number }).attempts = 9
    }).toThrow()
  })

  it('atomic write: a crash mid-write (simulated) leaves the previous file intact', async () => {
    const box = await Outbox.open(file)
    await box.enqueue(entryOp('a'))
    const before = await readFile(file, 'utf8')

    // The write dies half way: a partial tmp file is on disk and the rename never happens.
    const crashing: OutboxFs = {
      ...fsp,
      writeFile: (async (p: string, data: string, opts: { encoding: BufferEncoding; flush: boolean }) => {
        await fsp.writeFile(p, data.slice(0, 10), opts)
        throw new Error('power cut')
      }) as OutboxFs['writeFile'],
    }
    const victim = await Outbox.open(file, { fs: crashing })
    await expect(victim.enqueue(entryOp('b'))).rejects.toThrow('power cut')
    expect(victim.list().map((o) => o.id)).toEqual(['a'])
    expect(await readFile(file, 'utf8')).toBe(before)

    // A real crash leaves the tmp file behind: the next launch ignores and removes it.
    await writeFile(`${file}.tmp`, '{"version":1,"ops":[{"id":')
    const next = await Outbox.open(file)
    expect(next.corruptBackup).toBeNull()
    expect(next.list().map((o) => o.id)).toEqual(['a'])
    expect(await readdir(dir)).toEqual(['outbox.json'])
  })

  it('power-cut safety: the tmp file is flushed to disk before it replaces the outbox', async () => {
    const steps: string[] = []
    const watched: OutboxFs = {
      ...fsp,
      writeFile: (async (p: string, data: string, opts: unknown) => {
        steps.push(`write ${p.endsWith('.tmp') ? 'tmp' : 'file'} ${JSON.stringify(opts)}`)
        await fsp.writeFile(p, data, opts as { encoding: BufferEncoding; flush: boolean })
      }) as OutboxFs['writeFile'],
      rename: (async (a: string, b: string) => {
        steps.push('rename')
        await fsp.rename(a, b)
      }) as OutboxFs['rename'],
    }
    const box = await Outbox.open(file, { fs: watched })
    await box.enqueue(entryOp('a'))
    expect(steps).toEqual(['write tmp {"encoding":"utf8","flush":true}', 'rename'])
  })

  it('a failed rename removes the tmp file and keeps the previous state', async () => {
    const box = await Outbox.open(file)
    await box.enqueue(entryOp('a'))
    const failing: OutboxFs = {
      ...fsp,
      rename: (async () => {
        throw Object.assign(new Error('disk gone'), { code: 'EIO' })
      }) as OutboxFs['rename'],
    }
    const victim = await Outbox.open(file, { fs: failing })
    await expect(victim.ack('a')).rejects.toThrow('disk gone')
    expect(victim.size()).toBe(1)
    expect(await readdir(dir)).toEqual(['outbox.json'])
    expect((await Outbox.open(file)).size()).toBe(1)
  })

  it('retries a rename that Windows refuses for a moment (EPERM/EBUSY)', async () => {
    let refusals = 0
    const flaky: OutboxFs = {
      ...fsp,
      rename: (async (a: string, b: string) => {
        if (refusals++ < 2) throw Object.assign(new Error('locked'), { code: 'EPERM' })
        await fsp.rename(a, b)
      }) as OutboxFs['rename'],
    }
    const box = await Outbox.open(file, { fs: flaky })
    await box.enqueue(entryOp('a'))
    expect(refusals).toBe(3)
    expect((await Outbox.open(file)).size()).toBe(1)
  })

  for (const [what, content] of [
    ['unparseable', '{"version":1,"ops":[{"id":"a",'],
    ['wrong shape', '{"version":1,"ops":[{"id":"a","kind":"entry"}]}'],
    ['not an object', '[1,2,3]'],
    ['bad accepted entries', '{"version":1,"ops":[],"acceptedEntryIds":[42]}'],
  ] as const) {
    it(`a corrupt (${what}) file is moved aside, never deleted, and a fresh outbox starts`, async () => {
      await writeFile(file, content)
      const box = await Outbox.open(file, { now: () => new Date('2026-11-08T10:11:12.345Z') })
      expect(box.size()).toBe(0)
      const backup = join(dir, 'outbox.corrupt-2026-11-08T10-11-12-345Z.json')
      expect(box.corruptBackup).toBe(backup)
      expect(await readFile(backup, 'utf8')).toBe(content)
      await box.enqueue(entryOp('b'))
      const again = await Outbox.open(file)
      expect(again.corruptBackup).toBeNull()
      expect(again.list().map((o) => o.id)).toEqual(['b'])
    })
  }

  it('close() lets the writes already asked for finish, then refuses every write', async () => {
    // Another person signs in: this queue is set aside, and nothing may write the file again.
    const box = await Outbox.open(file)
    const first = box.enqueue(entryOp('a'))
    const closing = box.close()
    await first
    await closing
    await expect(box.enqueue(entryOp('b'))).rejects.toThrow(/closed/)
    await expect(box.edit((ops) => ops)).rejects.toThrow(/closed/)
    expect((await Outbox.open(file)).list().map((o) => o.id)).toEqual(['a'])
  })

  it('removeWithRetry retries a delete Windows refuses for a moment (EBUSY/EPERM/EACCES), then gives up', async () => {
    const target = join(dir, 'shot.webp')
    await writeFile(target, 'x')
    const codes = ['EBUSY', 'EPERM', 'EACCES']
    let calls = 0
    const flaky: OutboxFs = {
      ...fsp,
      rm: (async (p: string, o?: Parameters<typeof fsp.rm>[1]) => {
        const code = codes[calls++]
        if (code) throw Object.assign(new Error('held by an antivirus'), { code })
        await fsp.rm(p, o)
      }) as OutboxFs['rm'],
    }
    await removeWithRetry(flaky, target)
    expect(calls).toBe(4)
    expect(await readdir(dir)).toEqual([])
    // A missing file is fine; a file that stays locked rejects after a few tries.
    await removeWithRetry(fsp, target)
    let tries = 0
    const stuck: OutboxFs = {
      ...fsp,
      rm: (async () => {
        tries++
        throw Object.assign(new Error('locked'), { code: 'EBUSY' })
      }) as OutboxFs['rm'],
    }
    await expect(removeWithRetry(stuck, target)).rejects.toThrow('locked')
    expect(tries).toBe(5)
  })

  it('an unreadable file (not a parse error) fails open instead of being moved aside', async () => {
    await writeFile(file, '{"version":1,"ops":[]}')
    const locked: OutboxFs = {
      ...fsp,
      readFile: (async () => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }) as OutboxFs['readFile'],
    }
    await expect(Outbox.open(file, { fs: locked })).rejects.toThrow('busy')
    expect(await readdir(dir)).toEqual(['outbox.json'])
  })
})
