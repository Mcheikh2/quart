/**
 * The seller's guard on Clerk (spec §5.3), for every admin page and server action. A seller is
 * admitted only when ALL of these hold:
 *
 * - a Clerk session whose Quart user is a super-admin with NO membership (a flag on a member is
 *   no seller, and never a customer either: `viewerFromClerkUser`);
 * - the Clerk user has the authenticator app (`totpEnabled`);
 * - the session passed a second factor within the last 12 hours (`fva[1]`, read directly; never
 *   `has({ reverification })`, which falls back to the password for users without a second factor).
 *
 * Everyone else is sent on (Plan 3C Task 4): a seller without the authenticator to its setup
 * (/admin/setup), a seller whose second factor is missing or older than 12 hours to the code step
 * (/admin/verify, Clerk's reverification), anyone else to the seller's log-in (/admin/login).
 *
 * The first time the admin area sees a seller's fresh second factor, it records the sign-in
 * (`admin.signin`): Clerk checks the codes and keeps the failures; Quart keeps who came in, when.
 */
import { cache } from 'react';
import { and, eq, gte } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { audit } from '@/server/audit';
import { getClerk } from '@/server/auth/clerk';
import type { ClerkSeam } from '@/server/auth/clerk-types';
import { clerkUser } from '@/server/auth/clerk-users';
import { getDb, type Db } from '@/server/db/client';
import { auditLog, memberships, users } from '@/server/db/schema';

/** How long a second factor lets a seller in: 12 hours, not sliding. */
export const ADMIN_SECOND_FACTOR_MAX_MINUTES = 12 * 60;

/**
 * How far apart two readings of the same second factor can be. Clerk's token gives its age in
 * whole minutes and is refreshed about every minute, so `now - age` lands up to two minutes after
 * the real moment. Two sign-ins closer than twice this are recorded once.
 */
const SAME_FACTOR_MS = 2 * 60_000;

/** A signed-in seller. */
export interface AdminViewer {
  userId: string;
  name: string;
  email: string;
  /** When the session last passed its second factor; the seller is let in until 12 hours after. */
  secondFactorAt: Date;
}

/** A seller on the way in (signed in to Clerk, short of the authenticator or of a fresh code). */
export interface SellerAccount {
  userId: string;
  name: string;
  email: string;
}

/** Where a Clerk session stands with the seller area. */
export type AdminAccess =
  | { kind: 'admin'; admin: AdminViewer }
  /** A seller whose Clerk account has no authenticator yet: its setup. */
  | { kind: 'setup'; seller: SellerAccount }
  /** A seller whose session's second factor is missing or older than 12 hours: the code step. */
  | { kind: 'verify'; seller: SellerAccount }
  /** Nobody, a customer, a flagged member, a Clerk account Quart doesn't know: the seller's log-in. */
  | { kind: 'login' };

/** The page each kind belongs on. */
export const ADMIN_PATHS: Record<AdminAccess['kind'], string> = {
  admin: '/admin',
  setup: '/admin/setup',
  verify: '/admin/verify',
  login: '/admin/login',
};

/** Where the Clerk session of this request stands with the seller area. Reads only. */
export async function adminAccess(db: Db, clerk: ClerkSeam, now: Date): Promise<AdminAccess> {
  const clerkUserId = await clerk.currentUserId();
  if (!clerkUserId) return { kind: 'login' };
  const [user] = await db
    .select({ id: users.id, name: users.name, email: users.email, isSuperAdmin: users.isSuperAdmin, membershipId: memberships.id })
    .from(users)
    .leftJoin(memberships, eq(memberships.userId, users.id))
    .where(eq(users.clerkUserId, clerkUserId))
    .limit(1);
  if (!user?.isSuperAdmin || user.membershipId) return { kind: 'login' };
  const seller: SellerAccount = { userId: user.id, name: user.name, email: user.email };
  // the authenticator, as Clerk said within the last minute (or since its last user.updated, or
  // since the setup said it was done)
  const info = await clerkUser(clerkUserId, now, clerk);
  if (!info) return { kind: 'login' };
  if (!info.totpEnabled) return { kind: 'setup', seller };
  const age = await clerk.secondFactorAgeMinutes();
  if (age === null || age > ADMIN_SECOND_FACTOR_MAX_MINUTES) return { kind: 'verify', seller };
  return { kind: 'admin', admin: { ...seller, secondFactorAt: new Date(now.getTime() - age * 60_000) } };
}

/** The seller behind the Clerk session, or null. Reads only: it never writes. */
export async function adminFromClerk(db: Db, clerk: ClerkSeam, now: Date): Promise<AdminViewer | null> {
  const access = await adminAccess(db, clerk, now);
  return access.kind === 'admin' ? access.admin : null;
}

/**
 * `admin.signin`, once per fresh second factor: written at the factor's time the first time the
 * admin area sees it, never again for the same one (whatever the minute rounding, and however many
 * requests arrive at once). No `method`: Clerk's token doesn't say which factor it was.
 */
export async function recordAdminSignIn(db: Db, admin: AdminViewer): Promise<void> {
  const since = new Date(admin.secondFactorAt.getTime() - SAME_FACTOR_MS);
  const seen = (tx: Db) =>
    tx
      .select({ id: auditLog.id })
      .from(auditLog)
      .where(and(eq(auditLog.actorUserId, admin.userId), eq(auditLog.action, 'admin.signin'), gte(auditLog.createdAt, since)))
      .limit(1);
  // most requests: already recorded, nothing to lock
  if ((await seen(db)).length > 0) return;
  await db.transaction(async (tx) => {
    // one writer per seller: two requests seeing the same new factor write it once
    await tx.select({ id: users.id }).from(users).where(eq(users.id, admin.userId)).for('update');
    if ((await seen(tx as unknown as Db)).length > 0) return;
    await audit(tx as unknown as Db, {
      companyId: null,
      actorUserId: admin.userId,
      action: 'admin.signin',
      targetType: 'user',
      targetId: admin.userId,
      at: admin.secondFactorAt,
    });
  });
}

/** This request's standing with the seller area; a fresh second factor is recorded the first time. */
export const getAdminAccess = cache(async (): Promise<AdminAccess> => {
  const db = await getDb();
  const access = await adminAccess(db, getClerk(), new Date());
  if (access.kind === 'admin') await recordAdminSignIn(db, access.admin);
  return access;
});

/** The signed-in seller of this request, or null. */
export async function getAdmin(): Promise<AdminViewer | null> {
  const access = await getAdminAccess();
  return access.kind === 'admin' ? access.admin : null;
}

/**
 * The signed-in seller, for every admin page and server action; anyone else is sent on (see
 * `AdminAccess`). Every admin action awaits it as its first statement (an action can be posted to
 * without its page).
 */
export async function requireAdmin(): Promise<AdminViewer> {
  const access = await getAdminAccess();
  if (access.kind !== 'admin') redirect(ADMIN_PATHS[access.kind]);
  return access.admin;
}
