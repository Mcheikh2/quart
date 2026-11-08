import * as nodeFs from 'node:fs/promises'
import { dirname } from 'node:path'

/** The file operations the store uses; injectable for tests. */
export type TokenFs = Pick<typeof nodeFs, 'mkdir' | 'readFile' | 'rename' | 'rm' | 'writeFile'>

export interface SecretCipher {
  encrypt(plain: string): Buffer
  decrypt(buf: Buffer): string
  available(): boolean
}

/**
 * Keeps the device token encrypted on disk. Without OS encryption the token lives in memory for
 * the session only (`persistent` is false) and nothing is written.
 */
export class TokenStore {
  private memory: string | null = null

  constructor(
    private readonly file: string,
    private readonly cipher: SecretCipher,
    private readonly fs: TokenFs = nodeFs,
  ) {}

  get persistent(): boolean {
    return this.cipher.available()
  }

  /** The token held in memory (after `load` or `save`), for the API client's synchronous `getToken`. */
  current(): string | null {
    return this.memory
  }

  async load(): Promise<string | null> {
    if (this.memory !== null) return this.memory
    if (!this.cipher.available()) return null
    let data: Buffer
    try {
      data = await this.fs.readFile(this.file)
    } catch {
      return null
    }
    try {
      const token = this.cipher.decrypt(data)
      this.memory = token
      return token
    } catch {
      await this.fs.rm(this.file, { force: true }).catch(() => undefined)
      return null
    }
  }

  async save(token: string): Promise<void> {
    if (!this.cipher.available()) {
      this.memory = token
      return
    }
    await this.fs.mkdir(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    try {
      await this.fs.writeFile(tmp, this.cipher.encrypt(token), { mode: 0o600 })
      await this.fs.rename(tmp, this.file)
    } catch (e) {
      await this.fs.rm(tmp, { force: true }).catch(() => undefined)
      throw e
    }
    this.memory = token
  }

  async clear(): Promise<void> {
    this.memory = null
    await this.fs.rm(this.file, { force: true })
  }
}
