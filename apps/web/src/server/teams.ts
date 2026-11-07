import { and, eq } from 'drizzle-orm';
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

/** The team must be in the viewer's company, and so must every membership (else not_found). */
async function loadScope(db: Db, viewer: Viewer, teamId: string, membershipIds: string[]) {
  const ids = [...new Set(membershipIds)];
  // Compare in memory so a malformed id is not_found, not a Postgres error.
  const teamRows = await db
    .select({ id: teams.id })
    .from(teams)
    .where(eq(teams.companyId, viewer.companyId));
  if (!teamRows.some((t) => t.id === teamId)) throw new AppError('not_found', 404);
  const members = await db
    .select({ id: memberships.id, role: memberships.role, status: memberships.status })
    .from(memberships)
    .where(eq(memberships.companyId, viewer.companyId));
  const byId = new Map(members.map((m) => [m.id, m]));
  const rows = [];
  for (const id of ids) {
    const m = byId.get(id);
    if (!m) throw new AppError('not_found', 404);
    rows.push(m);
  }
  return { ids, rows };
}

export async function setTeamMembers(
  db: Db,
  viewer: Viewer,
  teamId: string,
  membershipIds: string[],
): Promise<void> {
  await assertCan(db, viewer, 'people.manage');
  const { ids, rows } = await loadScope(db, viewer, teamId, membershipIds);
  if (rows.some((m) => m.status !== 'active')) throw new AppError('validation', 422);
  await db.transaction(async (tx) => {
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
  const { ids, rows } = await loadScope(db, viewer, teamId, membershipIds);
  if (rows.some((m) => m.role === 'employee')) throw new AppError('role_not_manager', 422);
  if (rows.some((m) => m.status !== 'active')) throw new AppError('validation', 422);
  await db.transaction(async (tx) => {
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
