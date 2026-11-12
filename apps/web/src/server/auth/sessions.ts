import { createHash, randomBytes } from 'node:crypto';
import { and, eq, ne } from 'drizzle-orm';
import type { Db } from '@/server/db/client';
import { sessions, users, type SessionKind } from '@/server/db/schema';
import { hashPassword, verifyPassword } from './password';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/**
 * How long a session lasts. Customer sessions slide (`REFRESH_AFTER_MS`); a seller's `admin`
 * session lasts 12 hours from its second step and never slides (spec §5.1).
 */
export const SESSION_LIFETIME_MS: Record<SessionKind, number> = {
  web: 30 * DAY_MS,
  device: 180 * DAY_MS,
  admin: 12 * HOUR_MS,
};
/** A seller's password opens a challenge for the second step that lasts this long. */
export const ADMIN_CHALLENGE_MS = 10 * 60_000;
/** Sliding refresh happens at most this often. */
export const REFRESH_AFTER_MS = HOUR_MS;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function createSession(
  db: Db,
  userId: string,
  // admin sessions are made only by server/admin/auth.ts, which starts them as a challenge
  opts: { kind: Exclude<SessionKind, 'admin'>; deviceName?: string; platform?: string; now: Date },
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

/** Ends a customer session. A seller's `admin` session is ended only on the admin side. */
export async function revokeSession(db: Db, token: string): Promise<void> {
  await db.delete(sessions).where(and(eq(sessions.tokenHash, hashToken(token)), ne(sessions.kind, 'admin')));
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

/**
 * Checks `password` against `hashed`, or, when there is no account (`hashed` null), against a
 * dummy hash and fails: both cost one argon2 verify, so the time taken doesn't tell whether an
 * address has an account.
 */
export async function checkPassword(hashed: string | null, password: string): Promise<boolean> {
  if (hashed === null) {
    await verifyPassword(await getDummyHash(), password);
    return false;
  }
  return verifyPassword(hashed, password);
}

/**
 * The customer sign-in (web and device). A super-admin is refused like a wrong password, after the
 * same password check, so a seller's account never gets a customer session, not even for a moment.
 */
export async function loginWithPassword(
  db: Db,
  email: string,
  password: string,
): Promise<{ userId: string } | null> {
  const [user] = await db
    .select({ id: users.id, passwordHash: users.passwordHash, isSuperAdmin: users.isSuperAdmin })
    .from(users)
    .where(eq(users.email, normalizeEmail(email)))
    .limit(1);
  const ok = await checkPassword(user?.passwordHash ?? null, password);
  return ok && user && !user.isSuperAdmin ? { userId: user.id } : null;
}
