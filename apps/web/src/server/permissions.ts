import { and, eq, inArray } from 'drizzle-orm';
import type { Viewer } from '@/server/auth/viewer';
import type { Db } from '@/server/db/client';
import { memberships, teamManagers, teamMembers, type Role } from '@/server/db/schema';
import { AppError } from '@/server/errors';

export type Action =
  | 'board.view'
  | 'member.viewData'
  | 'time.edit'
  | 'approvals.decide'
  | 'projects.manage'
  | 'people.manage'
  | 'settings.manage'
  | 'billing.manage';

/**
 * How a target membership is checked when one is given:
 * - visible: must be in visibleMembershipIds (self, managed team, or whole company)
 * - managedOrAll: owner/admin may act on anyone in the company; a manager only on
 *   members of their own teams (not themselves)
 */
type TargetRule = 'visible' | 'managedOrAll';

interface Rule {
  roles: readonly Role[];
  target?: TargetRule;
}

const ALL: readonly Role[] = ['owner', 'admin', 'manager', 'employee'];

/** Spec section 5, as data. */
const RULES: Record<Action, Rule> = {
  'board.view': { roles: ALL },
  'member.viewData': { roles: ALL, target: 'visible' },
  'time.edit': { roles: ['owner', 'admin'], target: 'visible' },
  'approvals.decide': { roles: ['owner', 'admin', 'manager'], target: 'managedOrAll' },
  'projects.manage': { roles: ['owner', 'admin', 'manager'] },
  'people.manage': { roles: ['owner', 'admin'] },
  'settings.manage': { roles: ['owner', 'admin'] },
  'billing.manage': { roles: ['owner'] },
};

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

export async function assertCan(
  db: Db,
  viewer: Viewer,
  action: Action,
  targetMembershipId?: string,
): Promise<void> {
  const rule = RULES[action];
  if (!rule.roles.includes(viewer.role)) throw new AppError('forbidden', 403);
  if (targetMembershipId === undefined || !rule.target) return;

  let allowed: boolean;
  if (rule.target === 'managedOrAll' && viewer.role === 'manager') {
    allowed = (await managedMembershipIds(db, viewer)).has(targetMembershipId);
  } else {
    allowed = (await visibleMembershipIds(db, viewer)).includes(targetMembershipId);
  }
  if (!allowed) throw new AppError('forbidden', 403);
}
