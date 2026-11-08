import { createHmac, timingSafeEqual } from 'node:crypto';

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

function mac(payloadPart: string, secret: string): Buffer {
  return createHmac('sha256', secret).update(payloadPart).digest();
}

/** `base64url(JSON payload) + '.' + base64url(HMAC-SHA256)`. The payload carries `exp` (epoch seconds). */
export function signToken(payload: object, secret: string): string {
  const part = b64(JSON.stringify(payload));
  return `${part}.${b64(mac(part, secret))}`;
}

/** The payload if the signature is valid and `exp` has not passed, otherwise null. Never throws. */
export function verifyToken<T extends { exp: number }>(token: string, secret: string, now: Date): T | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [part, sig] = parts as [string, string];
  const given = Buffer.from(sig, 'base64url');
  const expected = mac(part, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as T;
    if (typeof payload?.exp !== 'number' || payload.exp < Math.floor(now.getTime() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}
