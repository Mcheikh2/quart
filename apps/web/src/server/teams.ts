import { and, eq, inArray } from 'drizzle-orm';
import type { Viewer } from '@/server/auth/viewer';
import { audit } from '@/server/audit';
import type { Db } from '@/server/db/client';
import { memberships, teamManagers, teamMembers, teams } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { assertCan } from '@/server/permissions';

export async function createTeam(db: Db, viewer: Viewer, name: string): Promise<{ teamId: string }> {
  await assertCan(db, viewer, 'people.manage');
  const trimmed = name.trim();
  if (!trimmed) throw new AppError('validation', 422);
  return db.transaction(async (tx) => {
    const [team] = await tx
      .insert(teams)
      .values({ companyId: viewer.companyId, name: trimmed })
      .returning({ id: teams.id });
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'team.created',
      targetType: 'team',
      targetId: team!.id,
      meta: { name: trimmed },
    });
    return { teamId: team!.id };
  });
}

/**
 * Runs inside the caller's transaction. The team must be in the viewer's company, and so must
 * every membership (else not_found). The team row and the referenced membership rows are locked
 * FOR SHARE (ordered by id), so a concurrent changeRole or deactivateMember waits for this
 * transaction and the role/status read here is still true when the rows are written.
 */
async function loadScope(tx: Db, viewer: Viewer, teamId: string, membershipIds: string[]) {
  const ids = [...new Set(membershipIds)];
  // Compare in memory so a malformed id is not_found, not a Postgres error.
  const teamRows = await tx
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.companyId, viewer.companyId));
  if (!teamRows.some((t) => t.id === teamId)) throw new AppError('not_found', 404);
  const companyMembers = await tx
    .select({ id: memberships.id })
    .from(memberships)
    .where(eq(memberships.companyId, viewer.companyId));
  const known = new Set(companyMembers.map((m) => m.id));
  if (ids.some((id) => !known.has(id))) throw new AppError('not_found', 404);
  await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for('share');
  const rows =
    ids.length === 0
      ? []
      : await tx
          .select({ id: memberships.id, role: memberships.role, status: memberships.status })
          .from(memberships)
          .where(and(eq(memberships.companyId, viewer.companyId), inArray(memberships.id, ids)))
          .orderBy(memberships.id)
          .for('share');
  return { ids, rows };
}

export async function setTeamMembers(
  db: Db,
  viewer: Viewer,
  teamId: string,
  membershipIds: string[],
): Promise<void> {
  await assertCan(db, viewer, 'people.manage');
  await db.transaction(async (tx) => {
    const { ids, rows } = await loadScope(tx, viewer, teamId, membershipIds);
    if (rows.some((m) => m.status !== 'active')) throw new AppError('validation', 422);
    await tx
      .delete(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.companyId, viewer.companyId)));
    if (ids.length > 0) {
      await tx
        .insert(teamMembers)
        .values(ids.map((membershipId) => ({ teamId, membershipId, companyId: viewer.companyId })));
    }
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'team.members_set',
      targetType: 'team',
      targetId: teamId,
      meta: { membershipIds: ids },
    });
  });
}

export async function setTeamManagers(
  db: Db,
  viewer: Viewer,
  teamId: string,
  membershipIds: string[],
): Promise<void> {
  await assertCan(db, viewer, 'people.manage');
  await db.transaction(async (tx) => {
    const { ids, rows } = await loadScope(tx, viewer, teamId, membershipIds);
    if (rows.some((m) => m.role === 'employee')) throw new AppError('role_not_manager', 422);
    if (rows.some((m) => m.status !== 'active')) throw new AppError('validation', 422);
    await tx
      .delete(teamManagers)
      .where(and(eq(teamManagers.teamId, teamId), eq(teamManagers.companyId, viewer.companyId)));
    if (ids.length > 0) {
      await tx
        .insert(teamManagers)
        .values(ids.map((membershipId) => ({ teamId, membershipId, companyId: viewer.companyId })));
    }
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'team.managers_set',
      targetType: 'team',
      targetId: teamId,
      meta: { membershipIds: ids },
    });
  });
}
