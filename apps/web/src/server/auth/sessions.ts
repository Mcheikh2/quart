import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from '@/server/db/client';
import { sessions, users, type SessionKind } from '@/server/db/schema';
import { hashPassword, verifyPassword } from './password';

const DAY_MS = 86_400_000;
export const SESSION_LIFETIME_MS: Record<SessionKind, number> = {
  web: 30 * DAY_MS,
  device: 180 * DAY_MS,
};
/** Sliding refresh happens at most this often. */
export const REFRESH_AFTER_MS = 3_600_000;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function createSession(
  db: Db,
  userId: string,
  opts: { kind: SessionKind; deviceName?: string; platform?: string; now: Date },
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(opts.now.getTime() + SESSION_LIFETIME_MS[opts.kind]);
  await db.insert(sessions).values({
    userId,
    tokenHash: hashToken(token),
    kind: opts.kind,
    deviceName: opts.deviceName ?? null,
    platform: opts.platform ?? null,
    lastSeenAt: opts.now,
    expiresAt,
  });
  return { token, expiresAt };
}

export async function revokeSession(db: Db, token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, hashToken(token)));
}

// Verified against when the email is unknown, so both paths cost one argon2 verify. Computed
// once; a failure is not kept, so the next unknown-email login tries again.
let dummyHash: Promise<string> | undefined;
function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword('quart-dummy-password-for-timing').catch((err: unknown) => {
    dummyHash = undefined;
    throw err;
  });
  return dummyHash;
}

export async function loginWithPassword(
  db: Db,
  email: string,
  password: string,
): Promise<{ userId: string } | null> {
  const [user] = await db
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.email, normalizeEmail(email)))
    .limit(1);
  if (!user) {
    await verifyPassword(await getDummyHash(), password);
    return null;
  }
  return (await verifyPassword(user.passwordHash, password)) ? { userId: user.id } : null;
}
