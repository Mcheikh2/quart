import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Db } from '@/server/db/client';
import { companies, invites, memberships } from '@/server/db/schema';
import { AppError } from '@/server/errors';

/**
 * The company's seats and how many are used: active members plus pending invites (not accepted,
 * not expired at `now`). Null seats is unlimited. One statement, so an invite accepted meanwhile
 * is counted once, as a member or as an invite.
 */
export async function seatUsage(
  db: Db,
  companyId: string,
  now: Date,
): Promise<{ used: number; seats: number | null }> {
  const [row] = await db
    .select({
      seats: companies.seats,
      members: db.$count(
        memberships,
        and(eq(memberships.companyId, companyId), eq(memberships.status, 'active')),
      ),
      pending: db.$count(
        invites,
        and(
          eq(invites.companyId, companyId),
          isNull(invites.acceptedAt),
          gt(invites.expiresAt, now),
        ),
      ),
    })
    .from(companies)
    .where(eq(companies.id, companyId));
  if (!row) throw new AppError('not_found', 404);
  return { used: row.members + row.pending, seats: row.seats };
}
