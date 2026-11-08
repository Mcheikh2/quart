import * as fsp from 'node:fs/promises'
import { mkdtemp, readdir, readFile, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TokenStore, type SecretCipher, type TokenFs } from '../src/main/auth/token-store'

const cipher = (available: boolean): SecretCipher => ({
  available: () => available,
  encrypt: (p) => Buffer.from(p, 'utf8').reverse(),
  decrypt: (b) => Buffer.from(b).reverse().toString('utf8'),
})

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'quart-ts-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('TokenStore', () => {
  it('round-trips through the cipher and never writes plaintext', async () => {
    const file = join(dir, 'token.bin')
    const s = new TokenStore(file, cipher(true))
    expect(s.persistent).toBe(true)
    await s.save('secret-token-123')
    const bytes = await readFile(file)
    expect(bytes.toString('latin1')).not.toContain('secret-token-123')
    expect(await new TokenStore(file, cipher(true)).load()).toBe('secret-token-123')
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600)
  })

  it('without encryption the token is not persisted', async () => {
    const file = join(dir, 'token.bin')
    const s = new TokenStore(file, cipher(false))
    expect(s.persistent).toBe(false)
    await s.save('secret-token-123')
    await expect(stat(file)).rejects.toThrow()
    expect(await s.load()).toBe('secret-token-123')
    expect(await new TokenStore(file, cipher(false)).load()).toBeNull()
  })

  it('clear deletes the file and the memory copy', async () => {
    const file = join(dir, 'token.bin')
    const s = new TokenStore(file, cipher(true))
    await s.save('abc')
    await s.clear()
    await expect(stat(file)).rejects.toThrow()
    expect(await s.load()).toBeNull()
    await s.clear()
  })

  it('current() is the token in memory, for the synchronous getToken of the client', async () => {
    const file = join(dir, 'token.bin')
    const s = new TokenStore(file, cipher(true))
    expect(s.current()).toBeNull()
    await s.save('abc')
    expect(s.current()).toBe('abc')
    const reopened = new TokenStore(file, cipher(true))
    expect(reopened.current()).toBeNull()
    await reopened.load()
    expect(reopened.current()).toBe('abc')
    await reopened.clear()
    expect(reopened.current()).toBeNull()
  })

  it('corrupt file loads as null and is deleted', async () => {
    const file = join(dir, 'token.bin')
    const bad: SecretCipher = {
      ...cipher(true),
      decrypt: () => {
        throw new Error('bad')
      },
    }
    await new TokenStore(file, cipher(true)).save('abc')
    expect(await new TokenStore(file, bad).load()).toBeNull()
    await expect(stat(file)).rejects.toThrow()
  })

  for (const failing of ['writeFile', 'rename'] as const) {
    it(`failed ${failing} leaves no tmp file, throws, and holds no token`, async () => {
      const file = join(dir, 'token.bin')
      const fs: TokenFs = {
        ...fsp,
        [failing]: async (...a: unknown[]) => {
          if (failing === 'writeFile') await (fsp.writeFile as (...x: unknown[]) => Promise<void>)(...a)
          throw new Error('disk full')
        },
      }
      const s = new TokenStore(file, cipher(true), fs)
      await expect(s.save('abc')).rejects.toThrow('disk full')
      expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([])
      expect(await s.load()).toBeNull()
    })
  }
})
