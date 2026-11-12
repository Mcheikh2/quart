/**
 * The seller's sign-in (spec §5.1, §5.3a), in two steps:
 *
 * 1. The password opens a challenge: an `admin` session with `mfa_verified_at` null that lasts 10
 *    minutes and opens nothing but the second step.
 * 2. A TOTP code (set up at the first sign-in) or a one-time recovery code turns it into a seller
 *    session: a new token, 12 hours, no sliding.
 *
 * **The lock.** Five failed checks (a wrong password or code) for one address in 15 minutes lock
 * that address until the oldest of them is 15 minutes old. While locked, an attempt is refused
 * before any password or code is checked, and recorded as `reason: 'locked'`; those refusals don't
 * count, so retrying doesn't push the time back. Attempts for one address run one at a time (an
 * advisory lock on the address, taken first in the transaction), so parallel requests can't all
 * slip in under the count. An address that is no seller's locks the same way, so the lock tells
 * nothing about who exists.
 *
 * **The record.** Every attempt is audited in the transaction that decides it, with no company:
 * `admin.signin_failed` (`{ email, reason: 'invalid' | 'locked' | 'mfa' }`; the actor is the seller
 * when the address is one, else null), `admin.signin_password_ok`, `admin.totp_enabled` and
 * `admin.signin` (`{ method: 'totp' | 'recovery', recoveryLeft? }`). Nothing typed is recorded.
 */
import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { audit } from '@/server/audit';
import { ADMIN_CHALLENGE_MS, SESSION_LIFETIME_MS, checkPassword, hashToken, normalizeEmail } from '@/server/auth/sessions';
import type { Db } from '@/server/db/client';
import { auditLog, memberships, sessions, users } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { issueRecoveryCodes, useRecoveryCode } from './recovery';
import { decryptSecret, encryptSecret, newTotpSecret, otpauthUrl, verifyTotp } from './totp';

export const ADMIN_LOCK_ATTEMPTS = 5;
export const ADMIN_LOCK_WINDOW_MS = 15 * 60_000;

const FAILED = 'admin.signin_failed';
/** No real address is longer; anything longer is cut before it is looked up or recorded. */
const MAX_EMAIL_LENGTH = 320;

/** A signed-in seller. */
export interface AdminViewer {
  userId: string;
  name: string;
  email: string;
  /** When the session ends (12 hours after the second step; it never slides). */
  expiresAt: Date;
}

export type FailureReason = 'invalid' | 'locked' | 'mfa';

export type PasswordStepResult =
  | { ok: true; token: string; next: 'setup' | 'verify'; expiresAt: Date }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'locked'; until: Date };

/** A seller session, made by the second step: its token replaces the challenge's. */
export interface SignedIn {
  ok: true;
  token: string;
  expiresAt: Date;
}

export type VerifyResult =
  | SignedIn
  | { ok: false; reason: 'mfa' | 'expired' }
  | { ok: false; reason: 'locked'; until: Date };

/** What a sign-in page needs to know about a challenge. */
export interface AdminChallenge {
  userId: string;
  email: string;
  name: string;
  next: 'setup' | 'verify';
  expiresAt: Date;
}

/* ---------- helpers ---------- */

/** Attempts for one address wait for each other, until the transaction ends. */
async function serialise(db: Db, email: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${`admin-signin:${email}`}))`);
}

/**
 * When the address unlocks, or null if it isn't locked: the fifth most recent counted failure
 * plus the window. Only failed checks count ('invalid', 'mfa'), not the lock's own refusals.
 */
async function lockedUntil(db: Db, email: string, now: Date): Promise<Date | null> {
  const recent = await db
    .select({ at: auditLog.createdAt })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.action, FAILED),
        sql`${auditLog.meta} ->> 'email' = ${email}`,
        sql`${auditLog.meta} ->> 'reason' in ('invalid', 'mfa')`,
        gt(auditLog.createdAt, new Date(now.getTime() - ADMIN_LOCK_WINDOW_MS)),
      ),
    )
    .orderBy(desc(auditLog.createdAt))
    .limit(ADMIN_LOCK_ATTEMPTS);
  if (recent.length < ADMIN_LOCK_ATTEMPTS) return null;
  return new Date(recent[ADMIN_LOCK_ATTEMPTS - 1]!.at.getTime() + ADMIN_LOCK_WINDOW_MS);
}

async function recordFailure(db: Db, email: string, sellerId: string | null, reason: FailureReason, now: Date) {
  await audit(db, {
    companyId: null,
    actorUserId: sellerId,
    action: FAILED,
    targetType: sellerId ? 'user' : null,
    targetId: sellerId,
    meta: { email, reason },
    at: now,
  });
}

async function insertAdminSession(
  db: Db,
  userId: string,
  now: Date,
  verified: boolean,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + (verified ? SESSION_LIFETIME_MS.admin : ADMIN_CHALLENGE_MS));
  await db.insert(sessions).values({
    userId,
    tokenHash: hashToken(token),
    kind: 'admin',
    lastSeenAt: now,
    expiresAt,
    mfaVerifiedAt: verified ? now : null,
  });
  return { token, expiresAt };
}

/** The session row behind a token, with its user and whether they have a membership. */
async function sessionRow(db: Db, token: string) {
  if (!token) return undefined;
  const [row] = await db
    .select({
      sessionId: sessions.id,
      kind: sessions.kind,
      expiresAt: sessions.expiresAt,
      mfaVerifiedAt: sessions.mfaVerifiedAt,
      userId: users.id,
      email: users.email,
      name: users.name,
      isSuperAdmin: users.isSuperAdmin,
      totpSecretEnc: users.totpSecretEnc,
      totpEnabledAt: users.totpEnabledAt,
      totpLastStep: users.totpLastStep,
      membershipId: memberships.id,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .leftJoin(memberships, eq(memberships.userId, users.id))
    .where(eq(sessions.tokenHash, hashToken(token)))
    .limit(1);
  return row;
}

type SessionRow = NonNullable<Awaited<ReturnType<typeof sessionRow>>>;

/** A seller is a super-admin with no membership (a customer account is never one). */
const isSeller = (r: Pick<SessionRow, 'isSuperAdmin' | 'membershipId'>) => r.isSuperAdmin && r.membershipId === null;

/** A live challenge: an admin session past the password, not yet past the second step. */
async function challengeRow(db: Db, token: string, now: Date): Promise<SessionRow | null> {
  const row = await sessionRow(db, token);
  if (!row || row.kind !== 'admin' || row.mfaVerifiedAt !== null) return null;
  if (row.expiresAt.getTime() <= now.getTime() || !isSeller(row)) return null;
  return row;
}

/** Spends the challenge. False if it was spent already (by another request, or a sign-out). */
async function consumeChallenge(db: Db, sessionId: string): Promise<boolean> {
  const gone = await db
    .delete(sessions)
    .where(and(eq(sessions.id, sessionId), eq(sessions.kind, 'admin'), isNull(sessions.mfaVerifiedAt)))
    .returning({ id: sessions.id });
  return gone.length > 0;
}

/** Thrown inside a transaction to undo it when its challenge was spent under it. */
class ChallengeGone extends Error {}

/* ---------- step 1: the password ---------- */

export async function adminPasswordStep(
  db: Db,
  input: { email: string; password: string; now: Date },
): Promise<PasswordStepResult> {
  const email = normalizeEmail(input.email).slice(0, MAX_EMAIL_LENGTH);
  const { now } = input;
  return db.transaction(async (txn) => {
    const tx = txn as unknown as Db;
    await serialise(tx, email);
    const [account] = await tx
      .select({
        id: users.id,
        passwordHash: users.passwordHash,
        isSuperAdmin: users.isSuperAdmin,
        totpEnabledAt: users.totpEnabledAt,
        membershipId: memberships.id,
      })
      .from(users)
      .leftJoin(memberships, eq(memberships.userId, users.id))
      .where(eq(users.email, email))
      .limit(1);
    const seller = account && isSeller(account) ? account : null;

    const until = await lockedUntil(tx, email, now);
    if (until) {
      await recordFailure(tx, email, seller?.id ?? null, 'locked', now);
      return { ok: false, reason: 'locked', until };
    }
    // One argon2 check whoever the address belongs to (or none), so the time tells nothing.
    const passwordOk = await checkPassword(account?.passwordHash ?? null, input.password);
    if (!seller || !passwordOk) {
      await recordFailure(tx, email, seller?.id ?? null, 'invalid', now);
      return { ok: false, reason: 'invalid' };
    }

    const next = seller.totpEnabledAt ? 'verify' : 'setup';
    if (next === 'setup') {
      // a new challenge gets a new secret: whatever an unfinished setup showed before is dropped
      await tx
        .update(users)
        .set({ totpSecretEnc: null })
        .where(and(eq(users.id, seller.id), isNull(users.totpEnabledAt)));
    }
    const { token, expiresAt } = await insertAdminSession(tx, seller.id, now, false);
    await audit(tx, {
      companyId: null,
      actorUserId: seller.id,
      action: 'admin.signin_password_ok',
      targetType: 'user',
      targetId: seller.id,
      meta: { next },
      at: now,
    });
    return { ok: true, token, next, expiresAt };
  });
}

/** The live challenge behind a token, for the setup and verify pages; null for anything else. */
export async function adminChallengeFromToken(db: Db, token: string, now: Date): Promise<AdminChallenge | null> {
  const c = await challengeRow(db, token, now);
  if (!c) return null;
  return {
    userId: c.userId,
    email: c.email,
    name: c.name,
    next: c.totpEnabledAt ? 'verify' : 'setup',
    expiresAt: c.expiresAt,
  };
}

/* ---------- step 2, first time: setting up the authenticator ---------- */

/**
 * The secret to show for a challenge whose seller has no authenticator yet: the one this challenge
 * already stored (a reload shows the same QR code), else a new one, stored encrypted and not enabled
 * until a code confirms it. 401 for anything but such a challenge.
 */
export async function adminSetupStart(db: Db, token: string, now: Date): Promise<{ secret: string; otpauthUrl: string }> {
  const c = await challengeRow(db, token, now);
  if (!c || c.totpEnabledAt) throw new AppError('unauthorized', 401);
  let secret: string | null = null;
  if (c.totpSecretEnc) {
    try {
      secret = decryptSecret(c.totpSecretEnc, c.userId);
    } catch {
      secret = null; // written under another key: start over
    }
  }
  if (!secret) {
    secret = newTotpSecret();
    await db
      .update(users)
      .set({ totpSecretEnc: encryptSecret(secret, c.userId) })
      .where(and(eq(users.id, c.userId), isNull(users.totpEnabledAt)));
  }
  return { secret, otpauthUrl: otpauthUrl(secret, c.email) };
}

/**
 * A code from the new authenticator turns it on: TOTP enabled, ten recovery codes (shown once),
 * and the challenge becomes a seller session. A wrong code changes nothing.
 */
export async function adminSetupConfirm(
  db: Db,
  token: string,
  code: string,
  now: Date,
): Promise<(SignedIn & { recoveryCodes: string[] }) | { ok: false }> {
  return db.transaction(async (txn) => {
    const tx = txn as unknown as Db;
    const c = await challengeRow(tx, token, now);
    if (!c || c.totpEnabledAt || !c.totpSecretEnc) return { ok: false };
    let secret: string;
    try {
      secret = decryptSecret(c.totpSecretEnc, c.userId);
    } catch {
      return { ok: false };
    }
    const step = verifyTotp(secret, code, now);
    if (step === null) return { ok: false };

    if (!(await consumeChallenge(tx, c.sessionId))) return { ok: false };
    // the secret just checked is still the stored one, and nobody enabled one meanwhile
    const enabled = await tx
      .update(users)
      .set({ totpEnabledAt: now, totpLastStep: step })
      .where(and(eq(users.id, c.userId), isNull(users.totpEnabledAt), eq(users.totpSecretEnc, c.totpSecretEnc)))
      .returning({ id: users.id });
    if (enabled.length === 0) return { ok: false };

    const recoveryCodes = await issueRecoveryCodes(tx, c.userId, now);
    const session = await insertAdminSession(tx, c.userId, now, true);
    const actor = { companyId: null, actorUserId: c.userId, targetType: 'user', targetId: c.userId, at: now };
    await audit(tx, { ...actor, action: 'admin.totp_enabled' });
    await audit(tx, { ...actor, action: 'admin.signin', meta: { method: 'totp' } });
    return { ok: true, ...session, recoveryCodes };
  });
}

/* ---------- step 2, every later time ---------- */

/**
 * A TOTP code (for a later step than the last one accepted) or an unused recovery code. Success
 * replaces the challenge with a seller session; a failure counts toward the lock; while locked, the
 * challenge is closed and nothing is checked. `expired`: no live challenge for this token.
 */
export async function adminVerify(
  db: Db,
  token: string,
  input: { code: string } | { recoveryCode: string },
  now: Date,
): Promise<VerifyResult> {
  try {
    return await db.transaction(async (txn): Promise<VerifyResult> => {
      const tx = txn as unknown as Db;
      const found = await challengeRow(tx, token, now);
      if (!found?.totpEnabledAt) return { ok: false, reason: 'expired' };
      await serialise(tx, found.email);
      // read again under the lock: an attempt that just finished may have spent it
      const c = await challengeRow(tx, token, now);
      if (!c?.totpEnabledAt) return { ok: false, reason: 'expired' };

      const until = await lockedUntil(tx, c.email, now);
      if (until) {
        await recordFailure(tx, c.email, c.userId, 'locked', now);
        await consumeChallenge(tx, c.sessionId);
        return { ok: false, reason: 'locked', until };
      }

      let meta: { method: 'totp' } | { method: 'recovery'; recoveryLeft: number } | null = null;
      if ('recoveryCode' in input) {
        const used = await useRecoveryCode(tx, c.userId, input.recoveryCode, now);
        if (used.ok) meta = { method: 'recovery', recoveryLeft: used.left };
      } else {
        const step = c.totpSecretEnc ? verifyTotp(decryptSecret(c.totpSecretEnc, c.userId), input.code, now, c.totpLastStep) : null;
        if (step !== null) {
          // a code is good once: only a later step than the last one moves it
          const moved = await tx
            .update(users)
            .set({ totpLastStep: step })
            .where(and(eq(users.id, c.userId), or(isNull(users.totpLastStep), lt(users.totpLastStep, step))))
            .returning({ id: users.id });
          if (moved.length > 0) meta = { method: 'totp' };
        }
      }
      if (!meta) {
        await recordFailure(tx, c.email, c.userId, 'mfa', now);
        return { ok: false, reason: 'mfa' };
      }

      // undo the spent code if the challenge went away under us (a sign-out that took no lock)
      if (!(await consumeChallenge(tx, c.sessionId))) throw new ChallengeGone();
      const session = await insertAdminSession(tx, c.userId, now, true);
      await audit(tx, {
        companyId: null,
        actorUserId: c.userId,
        action: 'admin.signin',
        targetType: 'user',
        targetId: c.userId,
        meta,
        at: now,
      });
      return { ok: true, ...session };
    });
  } catch (err) {
    if (err instanceof ChallengeGone) return { ok: false, reason: 'expired' };
    throw err;
  }
}

/* ---------- the seller session ---------- */

/**
 * The seller behind a session token: an `admin` session past its second step, not expired (it
 * never slides: reading it changes nothing), of a super-admin with an authenticator and no
 * membership. Null for anything else, including every customer session.
 */
export async function adminFromToken(db: Db, token: string, now: Date): Promise<AdminViewer | null> {
  const row = await sessionRow(db, token);
  if (!row || row.kind !== 'admin' || row.mfaVerifiedAt === null) return null;
  if (row.expiresAt.getTime() <= now.getTime()) return null;
  if (!isSeller(row) || row.totpEnabledAt === null) return null;
  return { userId: row.userId, name: row.name, email: row.email, expiresAt: row.expiresAt };
}

/** Ends an admin session or challenge. Never touches a customer session, whatever the token. */
export async function revokeAdminSession(db: Db, token: string): Promise<void> {
  if (!token) return;
  await db.delete(sessions).where(and(eq(sessions.tokenHash, hashToken(token)), eq(sessions.kind, 'admin')));
}
