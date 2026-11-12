import { eq } from 'drizzle-orm';
import type { Locale } from '@quart/shared';
import type { Db } from '@/server/db/client';
import {
  companies,
  memberships,
  sessions,
  users,
  type CompanyStatus,
  type Role,
  type SessionKind,
} from '@/server/db/schema';
import { REFRESH_AFTER_MS, SESSION_LIFETIME_MS, hashToken } from './sessions';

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
 * The customer behind a session token, or null for an unknown, expired or deactivated one.
 * With `opts.kind`, a session of another kind is also null, so a device token cannot open
 * the dashboard and a web cookie cannot drive the device API. A seller's `admin` session is
 * never a customer, whatever is asked, and neither is a super-admin (who has no company anyway).
 */
export async function viewerFromToken(
  db: Db,
  token: string,
  now: Date,
  opts: { kind?: SessionKind } = {},
): Promise<Viewer | null> {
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
  if (row.kind === 'admin' || row.isSuperAdmin) return null;
  if (opts.kind && row.kind !== opts.kind) return null;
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
