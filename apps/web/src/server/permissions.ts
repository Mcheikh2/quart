import { and, eq, inArray } from 'drizzle-orm';
import type { Viewer } from '@/server/auth/viewer';
import type { Db } from '@/server/db/client';
import { memberships, teamManagers, teamMembers } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { RULES, roleCan, type Action } from '@/server/role-rules';

// The role table lives in role-rules.ts (no I/O, so the browser's navigation can use it too).
export { roleCan, type Action };

/** Members (active or deactivated) of teams the viewer manages. Empty unless role is manager. */
export async function managedMembershipIds(db: Db, viewer: Viewer): Promise<Set<string>> {
  if (viewer.role !== 'manager') return new Set();
  const rows = await db
    .selectDistinct({ id: teamMembers.membershipId })
    .from(teamMembers)
    .innerJoin(
      teamManagers,
      and(
        eq(teamManagers.teamId, teamMembers.teamId),
        eq(teamManagers.companyId, teamMembers.companyId),
      ),
    )
    .where(
      and(
        eq(teamManagers.membershipId, viewer.membershipId),
        eq(teamManagers.companyId, viewer.companyId),
      ),
    );
  return new Set(rows.map((r) => r.id));
}

export async function visibleMembershipIds(db: Db, viewer: Viewer): Promise<string[]> {
  if (viewer.role === 'owner' || viewer.role === 'admin') {
    const rows = await db
      .select({ id: memberships.id })
      .from(memberships)
      .where(eq(memberships.companyId, viewer.companyId));
    return rows.map((r) => r.id);
  }
  const ids = new Set<string>([viewer.membershipId]);
  for (const id of await managedMembershipIds(db, viewer)) ids.add(id);
  if (ids.size === 1) return [viewer.membershipId];
  // Defence in depth: re-scope to the viewer's company.
  const rows = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(and(eq(memberships.companyId, viewer.companyId), inArray(memberships.id, [...ids])));
  return rows.map((r) => r.id);
}

/**
 * Throws `forbidden` (403) unless the viewer's role allows `action`.
 *
 * - No target = role capability only; the caller must scope its data with
 *   `visibleMembershipIds` (e.g. `assertCan(db, v, 'member.viewData')` passes for every role).
 * - With a target it must also be in scope: visible (member.viewData, time.edit); managed or
 *   company-wide (approvals.decide; a manager never decides on themselves); or, for role-only
 *   actions, a membership of the viewer's company. Other-company, nonexistent or malformed ids
 *   are forbidden.
 * - Relies on `viewerFromToken` having already rejected deactivated memberships.
 */
export async function assertCan(
  db: Db,
  viewer: Viewer,
  action: Action,
  targetMembershipId?: string,
): Promise<void> {
  const rule = RULES[action];
  if (!roleCan(viewer.role, action)) throw new AppError('forbidden', 403);
  if (targetMembershipId === undefined) return;

  let allowed: boolean;
  if (rule.target === 'managedOrAll' && viewer.role === 'manager') {
    allowed =
      targetMembershipId !== viewer.membershipId &&
      (await managedMembershipIds(db, viewer)).has(targetMembershipId);
  } else if (rule.target) {
    allowed = (await visibleMembershipIds(db, viewer)).includes(targetMembershipId);
  } else {
    // Role-only action: compare in memory so a malformed id is forbidden, not a Postgres error.
    const rows = await db
      .select({ id: memberships.id })
      .from(memberships)
      .where(eq(memberships.companyId, viewer.companyId));
    allowed = rows.some((r) => r.id === targetMembershipId);
  }
  if (!allowed) throw new AppError('forbidden', 403);
}
