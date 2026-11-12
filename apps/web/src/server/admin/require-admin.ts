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
 * Anyone else goes to /admin/login. Plan 3C Task 4 adds the routing to the setup and code screens
 * and the `admin.signin` record on top of these same checks.
 */
import { cache } from 'react';
import { eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { getClerk } from '@/server/auth/clerk';
import type { ClerkSeam } from '@/server/auth/clerk-types';
import { clerkUser } from '@/server/auth/clerk-users';
import { getDb, type Db } from '@/server/db/client';
import { memberships, users } from '@/server/db/schema';

/** How long a second factor lets a seller in: 12 hours, not sliding. */
export const ADMIN_SECOND_FACTOR_MAX_MINUTES = 12 * 60;

/** A signed-in seller. */
export interface AdminViewer {
  userId: string;
  name: string;
  email: string;
  /** When the session last passed its second factor; the seller is let in until 12 hours after. */
  secondFactorAt: Date;
}

/** The seller behind the Clerk session, or null. Reads only: it never writes. */
export async function adminFromClerk(db: Db, clerk: ClerkSeam, now: Date): Promise<AdminViewer | null> {
  const clerkUserId = await clerk.currentUserId();
  if (!clerkUserId) return null;
  const [user] = await db
    .select({ id: users.id, name: users.name, email: users.email, isSuperAdmin: users.isSuperAdmin, membershipId: memberships.id })
    .from(users)
    .leftJoin(memberships, eq(memberships.userId, users.id))
    .where(eq(users.clerkUserId, clerkUserId))
    .limit(1);
  if (!user?.isSuperAdmin || user.membershipId) return null;
  // the authenticator, as Clerk said within the last minute (or since its last user.updated)
  if (!(await clerkUser(clerkUserId, now, clerk))?.totpEnabled) return null;
  const age = await clerk.secondFactorAgeMinutes();
  if (age === null || age > ADMIN_SECOND_FACTOR_MAX_MINUTES) return null;
  return { userId: user.id, name: user.name, email: user.email, secondFactorAt: new Date(now.getTime() - age * 60_000) };
}

/** The signed-in seller of this request, or null. */
export const getAdmin = cache(async (): Promise<AdminViewer | null> => adminFromClerk(await getDb(), getClerk(), new Date()));

/**
 * The signed-in seller, for every admin page and server action; anyone else goes to /admin/login.
 * Every admin action calls it as its first statement (an action can be posted to without its page).
 */
export async function requireAdmin(): Promise<AdminViewer> {
  const admin = await getAdmin();
  if (!admin) redirect('/admin/login');
  return admin;
}
