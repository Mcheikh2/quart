/**
 * The seller's authenticator: TOTP as every app knows it (RFC 6238: SHA-1, 6 digits, 30 s), with
 * one step of drift either way, and the shared secret kept encrypted at rest.
 *
 * The secret is encrypted with AES-256-GCM under `ADMIN_TOTP_KEY` (32 bytes, base64), with the
 * seller's user id as associated data, so a stored secret copied onto another account doesn't
 * decrypt. Stored as `iv.tag.ciphertext`, each base64url, with a fresh 12-byte IV every time.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';

/** How the account shows in the authenticator app ("Quart vendeur"), with the seller's email. */
export const TOTP_ISSUER = 'Quart vendeur';
const ALGORITHM = 'SHA1';
const DIGITS = 6;
const PERIOD_S = 30;
/** Steps either side of now that still count: one, for a phone clock a little off. */
const WINDOW = 1;

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
/**
 * Development only: a fixed, public key, so a local database keeps working across restarts. Never
 * used in production, where a missing key fails instead.
 */
const DEV_KEY = Buffer.from('quart-dev-only-admin-totp-key-32', 'utf8');
let warnedDevKey = false;

/** The key from `ADMIN_TOTP_KEY`, read at first use (so `next build` doesn't need it). */
function totpKey(): Buffer {
  const raw = process.env.ADMIN_TOTP_KEY?.trim();
  if (!raw) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('ADMIN_TOTP_KEY is required in production (32 random bytes, base64)');
    }
    if (!warnedDevKey) {
      warnedDevKey = true;
      console.warn('[admin] ADMIN_TOTP_KEY is not set: using the fixed development key. Never do this in production.');
    }
    return DEV_KEY;
  }
  const key = /^[A-Za-z0-9+/_-]+={0,2}$/.test(raw) ? Buffer.from(raw, 'base64') : Buffer.alloc(0);
  if (key.length !== KEY_BYTES) {
    throw new Error('ADMIN_TOTP_KEY must be 32 bytes, base64-encoded (e.g. `openssl rand -base64 32`)');
  }
  return key;
}

const aad = (userId: string) => Buffer.from(`quart-admin-totp:${userId}`, 'utf8');

export function encryptSecret(secret: string, userId: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', totpKey(), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(userId));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map((b) => b.toString('base64url')).join('.');
}

/** Throws if the value was changed, belongs to another user, or was written under another key. */
export function decryptSecret(stored: string, userId: string): string {
  const parts = stored.split('.');
  if (parts.length !== 3) throw new Error('malformed TOTP secret');
  const [iv, tag, ciphertext] = parts.map((p) => Buffer.from(p, 'base64url')) as [Buffer, Buffer, Buffer];
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) throw new Error('malformed TOTP secret');
  const decipher = createDecipheriv('aes-256-gcm', totpKey(), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad(userId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/** A new shared secret: 160 random bits (RFC 4226's recommended size), as base32. */
export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

/** The `otpauth://` link the QR code carries: "Quart vendeur" and the seller's email. */
export function otpauthUrl(secret: string, email: string): string {
  return new TOTP({
    issuer: TOTP_ISSUER,
    label: email,
    algorithm: ALGORITHM,
    digits: DIGITS,
    period: PERIOD_S,
    secret: Secret.fromBase32(secret),
  }).toString();
}

/** The 30-second step `now` falls in. */
export function totpStep(now: Date): number {
  return TOTP.counter({ period: PERIOD_S, timestamp: now.getTime() });
}

/**
 * The step a typed code is valid for (now, or one step either side), or null. With `afterStep`,
 * a code for that step or an earlier one is refused: a code is good once. Spaces in the typed code
 * are ignored ("482 913"). The comparison is constant-time (otpauth uses `timingSafeEqual`).
 */
export function verifyTotp(secret: string, code: string, now: Date, afterStep: number | null = null): number | null {
  const token = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(token)) return null;
  const delta = TOTP.validate({
    token,
    secret: Secret.fromBase32(secret),
    algorithm: ALGORITHM,
    digits: DIGITS,
    period: PERIOD_S,
    timestamp: now.getTime(),
    window: WINDOW,
    ...(afterStep === null ? {} : { afterCounter: afterStep }),
  });
  return delta === null ? null : totpStep(now) + delta;
}
