import { hash, verify, type Algorithm } from '@node-rs/argon2';

// argon2id, OWASP minimum profile: m = 19 MiB, t = 2, p = 1.
// 2 = Argon2id (the const enum cannot be imported under isolatedModules).
const PARAMS = { algorithm: 2 as Algorithm, memoryCost: 19456, timeCost: 2, parallelism: 1 };

export function hashPassword(plain: string): Promise<string> {
  return hash(plain, PARAMS);
}

/** Never throws: a malformed hash simply does not verify. */
export async function verifyPassword(hashed: string, plain: string): Promise<boolean> {
  try {
    return await verify(hashed, plain);
  } catch {
    return false;
  }
}
