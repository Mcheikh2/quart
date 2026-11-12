/**
 * A seller's ten one-time recovery codes, for signing in without the phone. Each is `xxxx-xxxx`
 * from a 32-character alphabet without look-alikes (no 0/o, no 1/l): 40 random bits. Only their
 * sha256 is stored; a plain hash is enough for random codes of that size, and the sign-in lock (5
 * failures per 15 minutes) bounds guessing. A code is matched by its hash and spent with one
 * conditional update, so it works once even when two requests race.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, count, eq, isNull } from 'drizzle-orm';
import type { Db } from '@/server/db/client';
import { adminRecoveryCodes } from '@/server/db/schema';

export const RECOVERY_ALPHABET = '23456789abcdefghijkmnpqrstuvwxyz';
export const RECOVERY_CODE_COUNT = 10;

function newCode(): string {
  // 256 is a multiple of 32, so `byte & 31` picks each character with the same chance
  const chars = [...randomBytes(8)].map((b) => RECOVERY_ALPHABET[b & 31]!);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

/**
 * The canonical `xxxx-xxxx` form of a typed code, or null if it can't be one. Case, spaces and the
 * hyphen don't matter ("K7MP 3XQ9" is "k7mp-3xq9").
 */
export function normalizeRecoveryCode(input: string): string | null {
  const plain = input.toLowerCase().replace(/[\s-]+/g, '');
  if (plain.length !== 8) return null;
  for (const ch of plain) if (!RECOVERY_ALPHABET.includes(ch)) return null;
  return `${plain.slice(0, 4)}-${plain.slice(4)}`;
}

/** sha256 (hex) of the canonical form. */
export function hashRecoveryCode(code: string): string {
  return createHash('sha256').update(code).digest('hex');
}

/**
 * Ten new codes for the seller, replacing any earlier ones. Returns them in the clear, once; only
 * their hashes are kept. `db` may be a transaction.
 */
export async function issueRecoveryCodes(db: Db, userId: string, now: Date): Promise<string[]> {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) codes.add(newCode());
  await db.delete(adminRecoveryCodes).where(eq(adminRecoveryCodes.userId, userId));
  await db.insert(adminRecoveryCodes).values(
    [...codes].map((code) => ({ userId, codeHash: hashRecoveryCode(code), createdAt: now })),
  );
  return [...codes];
}

/**
 * Spends one of the seller's unused codes. `left` is how many unused ones remain afterwards.
 * `db` may be a transaction.
 */
export async function useRecoveryCode(
  db: Db,
  userId: string,
  typed: string,
  now: Date,
): Promise<{ ok: true; left: number } | { ok: false }> {
  const code = normalizeRecoveryCode(typed);
  if (!code) return { ok: false };
  const spent = await db
    .update(adminRecoveryCodes)
    .set({ usedAt: now })
    .where(
      and(
        eq(adminRecoveryCodes.userId, userId),
        eq(adminRecoveryCodes.codeHash, hashRecoveryCode(code)),
        isNull(adminRecoveryCodes.usedAt),
      ),
    )
    .returning({ id: adminRecoveryCodes.id });
  if (spent.length === 0) return { ok: false };
  const [left] = await db
    .select({ n: count() })
    .from(adminRecoveryCodes)
    .where(and(eq(adminRecoveryCodes.userId, userId), isNull(adminRecoveryCodes.usedAt)));
  return { ok: true, left: left?.n ?? 0 };
}
