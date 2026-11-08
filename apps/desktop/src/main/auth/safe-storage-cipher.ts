import { safeStorage } from 'electron'
import type { SecretCipher } from './token-store'

/** Electron safeStorage (DPAPI / Keychain / libsecret) as a SecretCipher. */
export const safeStorageCipher: SecretCipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (buf) => safeStorage.decryptString(buf),
}
