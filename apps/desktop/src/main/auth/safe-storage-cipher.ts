import { safeStorage } from 'electron'
import type { SecretCipher } from './token-store'

let ready = false

/**
 * Electron 45 deprecates the synchronous `isEncryptionAvailable()`. The async check initialises the
 * encryptor once; call this after `app.whenReady()` and before the token store is used. Until then
 * (or when the OS offers no encryption) `available()` is false and the token stays in memory.
 */
export async function warmUpSafeStorage(): Promise<boolean> {
  ready = await safeStorage.isAsyncEncryptionAvailable().catch(() => false)
  return ready
}

/** Electron safeStorage (DPAPI / Keychain / libsecret) as a SecretCipher. */
export const safeStorageCipher: SecretCipher = {
  available: () => ready,
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (buf) => safeStorage.decryptString(buf),
}
