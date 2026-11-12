import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Db } from '@/server/db/client';
import { sessions, type SessionKind } from '@/server/db/schema';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/**
 * How long a Quart session lasts. The only kind left is the desktop's device key (signing in on
 * the web is Clerk's since Plan 3C): 180 days, sliding (`REFRESH_AFTER_MS`), so a device that keeps
 * syncing stays signed in, offline or not, whatever Clerk's own session does.
 */
export const SESSION_LIFETIME_MS: Record<SessionKind, number> = {
  device: 180 * DAY_MS,
};
/** Sliding refresh happens at most this often. */
export const REFRESH_AFTER_MS = HOUR_MS;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A device key: 32 random bytes, of which only the sha256 is stored. */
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
