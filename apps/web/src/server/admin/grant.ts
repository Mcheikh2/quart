/**
 * Seller access (spec §5.3), given from the command line only (`superadmin:grant`, never the web):
 * the address's Clerk account, made through the Backend API when Clerk has none, linked to a
 * Quart user with the super-admin flag and NO membership. A seller is never a company member, so
 * an address with a membership (active or not) is refused. The authenticator is set up at the
 * first sign-in (/admin/setup).
 */
import { and, eq, ne } from 'drizzle-orm';
import { audit } from '@/server/audit';
import type { ClerkSeam, ClerkUserInfo } from '@/server/auth/clerk-types';
import { normalizeEmail } from '@/server/auth/sessions';
import type { Db } from '@/server/db/client';
import { memberships, users } from '@/server/db/schema';
import { isValidEmail } from '@/server/email';

export type GrantRefusal =
  /** Not an email address. */
  | 'invalid_email'
  /** The address is a company member's. */
  | 'member'
  /** Clerk's account for it doesn't have it as its verified primary address. */
  | 'unverified'
  /** That Clerk account already signs in as another Quart user. */
  | 'linked_elsewhere'
  /** Clerk had no account and no password was given for a new one. */
  | 'no_password';

export type GrantResult =
  | { ok: true; userId: string; clerkUserId: string; createdClerkUser: boolean; alreadySeller: boolean }
  | { ok: false; reason: GrantRefusal };

class Refused extends Error {
  constructor(readonly reason: GrantRefusal) {
    super(reason);
  }
}

async function quartUser(db: Db, email: string, lock = false) {
  const query = db
    .select({ id: users.id, name: users.name, clerkUserId: users.clerkUserId, isSuperAdmin: users.isSuperAdmin })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  const [user] = lock ? await query.for('update') : await query;
  if (!user) return null;
  const [membership] = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.userId, user.id)).limit(1);
  return { ...user, member: Boolean(membership) };
}

/**
 * Grants seller access to `input.email`. `newPassword` is asked only when Clerk has no account for
 * the address (null: nothing is made). Running it again for a seller changes nothing.
 */
export async function grantSuperAdmin(
  db: Db,
  clerk: ClerkSeam,
  input: { email: string; name?: string },
  newPassword: () => Promise<string | null>,
  now: Date = new Date(),
): Promise<GrantResult> {
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) return { ok: false, reason: 'invalid_email' };
  const name = input.name?.trim() ?? '';
  const known = await quartUser(db, email);
  if (known?.member) return { ok: false, reason: 'member' };

  // Clerk's account: the one already linked, else the one with the address, else a new one
  let account: ClerkUserInfo | null = known?.clerkUserId ? await clerk.getUser(known.clerkUserId) : null;
  account ??= await clerk.findUserByEmail(email);
  let created = false;
  if (!account) {
    const password = await newPassword();
    if (password === null) return { ok: false, reason: 'no_password' };
    const id = await clerk.createUser({ email, password, name: name || known?.name || '' });
    // an address set through the Backend API is verified
    account = { id, primaryEmail: email, emailVerified: true, name, totpEnabled: false, unsafeMetadata: {} };
    created = true;
  }
  if (!account.emailVerified || !account.primaryEmail || normalizeEmail(account.primaryEmail) !== email) {
    return { ok: false, reason: 'unverified' };
  }
  const clerkUserId = account.id;
  if (known?.isSuperAdmin && known.clerkUserId === clerkUserId) {
    return { ok: true, userId: known.id, clerkUserId, createdClerkUser: created, alreadySeller: true };
  }

  try {
    return await db.transaction(async (tx) => {
      const t = tx as unknown as Db;
      // again, under the user's lock: a membership or a link made meanwhile still refuses
      const user = await quartUser(t, email, true);
      if (user?.member) throw new Refused('member');
      const [other] = await t
        .select({ id: users.id })
        .from(users)
        .where(user ? and(eq(users.clerkUserId, clerkUserId), ne(users.id, user.id)) : eq(users.clerkUserId, clerkUserId))
        .limit(1);
      if (other) throw new Refused('linked_elsewhere');

      let userId: string;
      if (user) {
        await t
          .update(users)
          .set({ clerkUserId, isSuperAdmin: true, ...(name ? { name } : {}) })
          .where(eq(users.id, user.id));
        userId = user.id;
      } else {
        const [row] = await t
          .insert(users)
          .values({ email, name: name || account.name || email.split('@')[0]!, clerkUserId, isSuperAdmin: true })
          .returning({ id: users.id });
        userId = row!.id;
      }
      // no actor: the command line has none
      await audit(t, {
        companyId: null,
        actorUserId: null,
        action: 'admin.account_granted',
        targetType: 'user',
        targetId: userId,
        meta: { email },
        at: now,
      });
      return { ok: true as const, userId, clerkUserId, createdClerkUser: created, alreadySeller: false };
    });
  } catch (err) {
    if (err instanceof Refused) return { ok: false, reason: err.reason };
    throw err;
  }
}
