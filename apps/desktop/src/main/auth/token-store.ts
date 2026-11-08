import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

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
  ) {}

  get persistent(): boolean {
    return this.cipher.available()
  }

  async load(): Promise<string | null> {
    if (this.memory !== null) return this.memory
    if (!this.cipher.available()) return null
    try {
      const token = this.cipher.decrypt(await readFile(this.file))
      this.memory = token
      return token
    } catch {
      return null
    }
  }

  async save(token: string): Promise<void> {
    this.memory = token
    if (!this.cipher.available()) return
    await mkdir(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    await writeFile(tmp, this.cipher.encrypt(token), { mode: 0o600 })
    await rename(tmp, this.file)
  }

  async clear(): Promise<void> {
    this.memory = null
    await rm(this.file, { force: true })
  }
}
