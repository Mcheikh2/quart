import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import type { Locale } from '@quart/shared';
import { audit } from '@/server/audit';
import type { Db } from '@/server/db/client';
import {
  companies,
  invites,
  memberships,
  sessions,
  users,
  type CompanyStatus,
  type Role,
} from '@/server/db/schema';
import { signupDraftFrom, type ClerkUserInfo, type SignupDraft } from './clerk-types';
import { clerkUser } from './clerk-users';
import { REFRESH_AFTER_MS, SESSION_LIFETIME_MS, hashToken, normalizeEmail } from './sessions';

export interface Viewer {
  userId: string;
  name: string;
  locale: Locale;
  /** user override ?? company timezone */
  timezone: string;
  isSuperAdmin: boolean;
  membershipId: string;
  companyId: string;
  role: Role;
  companyStatus: CompanyStatus;
  /**
   * While the company is read-only or suspended, when it stopped being active (`frozen_since`,
   * its first freeze); null while active, and for a freeze from before Plan 3 recorded it. Work
   * that ended by then is still accepted (`frozenAllows` in tracking.ts).
   */
  companyFrozenSince: Date | null;
}

/**
 * The customer behind a device key, or null for an unknown, expired or deactivated one. Device
 * keys are the only Quart sessions left (the web signs in with Clerk). A super-admin is never a
 * customer (they have no company anyway).
 */
export async function viewerFromToken(db: Db, token: string, now: Date): Promise<Viewer | null> {
  if (!token) return null;
  const [row] = await db
    .select({
      sessionId: sessions.id,
      kind: sessions.kind,
      lastSeenAt: sessions.lastSeenAt,
      expiresAt: sessions.expiresAt,
      userId: users.id,
      name: users.name,
      locale: users.locale,
      userTimezone: users.timezone,
      isSuperAdmin: users.isSuperAdmin,
      membershipId: memberships.id,
      membershipStatus: memberships.status,
      role: memberships.role,
      companyId: companies.id,
      companyTimezone: companies.timezone,
      companyStatus: companies.status,
      companyFrozenSince: companies.frozenSince,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .innerJoin(companies, eq(companies.id, memberships.companyId))
    .where(eq(sessions.tokenHash, hashToken(token)))
    .limit(1);

  if (!row) return null;
  if (row.kind !== 'device' || row.isSuperAdmin) return null;
  if (row.expiresAt.getTime() <= now.getTime()) return null;
  if (row.membershipStatus !== 'active') return null;

  if (now.getTime() - row.lastSeenAt.getTime() > REFRESH_AFTER_MS) {
    await db
      .update(sessions)
      .set({
        lastSeenAt: now,
        expiresAt: new Date(now.getTime() + SESSION_LIFETIME_MS[row.kind]),
      })
      .where(eq(sessions.id, row.sessionId));
  }

  return {
    userId: row.userId,
    name: row.name,
    locale: row.locale,
    timezone: row.userTimezone ?? row.companyTimezone,
    isSuperAdmin: row.isSuperAdmin,
    membershipId: row.membershipId,
    companyId: row.companyId,
    role: row.role,
    companyStatus: row.companyStatus,
    companyFrozenSince: row.companyFrozenSince,
  };
}

/* ---------- the Clerk user behind a web session ---------- */

const isUniqueViolation = (err: unknown) =>
  (err as { code?: unknown } | null)?.code === '23505' ||
  (err as { cause?: { code?: unknown } } | null)?.cause?.code === '23505';

async function linkedUserId(db: Db, clerkUserId: string): Promise<string | null> {
  const [row] = await db.select({ id: users.id }).from(users).where(eq(users.clerkUserId, clerkUserId)).limit(1);
  return row?.id ?? null;
}

/**
 * The Quart user a Clerk user signs in as: the one linked to it, or else, ONCE, the unlinked
 * CUSTOMER whose address is the Clerk user's VERIFIED primary address (spec §5.2: people created
 * before Clerk, the seeds without keys, an invite accepted before the first sign-in). An unverified
 * address never links, a user already linked to another Clerk account is never taken over, and a
 * seller (`is_super_admin`) is never linked by address: only `superadmin:grant` links a seller
 * (spec §5.3), so controlling a seller's inbox is not enough to become one.
 * `info` is the Clerk user when it had to be asked (only for an unlinked id; cached a minute).
 */
async function quartUserFor(
  db: Db,
  clerkUserId: string,
  now: Date,
): Promise<{ userId: string | null; info: ClerkUserInfo | null; asked: boolean }> {
  const linked = await linkedUserId(db, clerkUserId);
  if (linked) return { userId: linked, info: null, asked: false };

  const info = await clerkUser(clerkUserId, now);
  if (!info?.emailVerified || !info.primaryEmail) return { userId: null, info, asked: true };
  const email = normalizeEmail(info.primaryEmail);
  try {
    const [row] = await db
      .update(users)
      .set({ clerkUserId })
      .where(and(eq(users.email, email), isNull(users.clerkUserId), eq(users.isSuperAdmin, false)))
      .returning({ id: users.id });
    if (row) {
      const [membership] = await db
        .select({ companyId: memberships.companyId })
        .from(memberships)
        .where(eq(memberships.userId, row.id))
        .limit(1);
      await audit(db, {
        companyId: membership?.companyId ?? null,
        actorUserId: row.id,
        action: 'user.clerk_linked',
        targetType: 'user',
        targetId: row.id,
        at: now,
      });
      return { userId: row.id, info, asked: true };
    }
  } catch (err) {
    // another request linked the same pair first
    if (!isUniqueViolation(err)) throw err;
  }
  return { userId: await linkedUserId(db, clerkUserId), info, asked: true };
}

/** A user with their membership and company, if any (one company per person). */
async function userWithMembership(db: Db, userId: string) {
  const [row] = await db
    .select({
      userId: users.id,
      name: users.name,
      locale: users.locale,
      userTimezone: users.timezone,
      isSuperAdmin: users.isSuperAdmin,
      membershipId: memberships.id,
      membershipStatus: memberships.status,
      role: memberships.role,
      companyId: companies.id,
      companyTimezone: companies.timezone,
      companyStatus: companies.status,
      companyFrozenSince: companies.frozenSince,
    })
    .from(users)
    .leftJoin(memberships, eq(memberships.userId, users.id))
    .leftJoin(companies, eq(companies.id, memberships.companyId))
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

type UserRow = NonNullable<Awaited<ReturnType<typeof userWithMembership>>>;

function viewerOf(row: UserRow): Viewer | null {
  if (row.isSuperAdmin) return null;
  if (!row.membershipId || row.membershipStatus !== 'active' || !row.companyId || !row.role || !row.companyStatus) return null;
  return {
    userId: row.userId,
    name: row.name,
    locale: row.locale,
    timezone: row.userTimezone ?? row.companyTimezone ?? 'Europe/Paris',
    isSuperAdmin: false,
    membershipId: row.membershipId,
    companyId: row.companyId,
    role: row.role,
    companyStatus: row.companyStatus,
    companyFrozenSince: row.companyFrozenSince,
  };
}

/**
 * The customer a Clerk user is, or null: no Quart user (even after linking by verified address),
 * a deactivated member, or a seller (who is never a customer, membership or not). A suspended
 * company's member IS a viewer: `requireWebViewer` sends them to /suspended.
 */
export async function viewerFromClerkUser(db: Db, clerkUserId: string, now: Date): Promise<Viewer | null> {
  const { userId } = await quartUserFor(db, clerkUserId, now);
  if (!userId) return null;
  const row = await userWithMembership(db, userId);
  return row ? viewerOf(row) : null;
}

export type ResolvedClerkUser =
  | { kind: 'viewer'; viewer: Viewer }
  /**
   * A Clerk account with no Quart user (an interrupted sign-up, an invite not yet accepted): the
   * newest pending, unexpired invite for its VERIFIED address (its id: only a hash of the link's
   * token is stored), and the sign-up's company fields from Clerk, if any.
   */
  | { kind: 'no_user'; pendingInvite: string | null; signupDraft: SignupDraft | null }
  | { kind: 'deactivated' }
  | { kind: 'super_admin' };

/**
 * What a signed-in Clerk user is to Quart, for the routing after sign-in (spec §5.1): a viewer;
 * nobody yet ("Terminer la création de votre entreprise", or an invite); a deactivated member (the
 * "deactivated" message); or a seller (the admin side decides the rest).
 */
export async function resolveClerkUser(db: Db, clerkUserId: string, now: Date): Promise<ResolvedClerkUser> {
  const found = await quartUserFor(db, clerkUserId, now);
  const row = found.userId ? await userWithMembership(db, found.userId) : null;
  if (row) {
    if (row.isSuperAdmin) return { kind: 'super_admin' };
    const viewer = viewerOf(row);
    if (viewer) return { kind: 'viewer', viewer };
    if (row.membershipId) return { kind: 'deactivated' };
  }

  const info = found.asked ? found.info : await clerkUser(clerkUserId, now);
  let pendingInvite: string | null = null;
  if (info?.emailVerified && info.primaryEmail) {
    const [invite] = await db
      .select({ id: invites.id })
      .from(invites)
      .where(
        and(eq(invites.email, normalizeEmail(info.primaryEmail)), isNull(invites.acceptedAt), gt(invites.expiresAt, now)),
      )
      .orderBy(desc(invites.createdAt), desc(invites.id))
      .limit(1);
    pendingInvite = invite?.id ?? null;
  }
  return { kind: 'no_user', pendingInvite, signupDraft: signupDraftFrom(info?.unsafeMetadata) };
}
