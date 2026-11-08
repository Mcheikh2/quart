import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Viewer } from '@/server/auth/viewer';
import { audit } from '@/server/audit';
import type { Db } from '@/server/db/client';
import { memberships, teamManagers, teamMembers, teams, users } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { assertCan } from '@/server/permissions';

export const TEAM_NAME_MAX = 120;

/**
 * A new team: its name trimmed, 1 to 120 characters, and not the name of another team of the
 * company whatever the case (`validation`).
 */
export async function createTeam(db: Db, viewer: Viewer, name: string): Promise<{ teamId: string }> {
  await assertCan(db, viewer, 'people.manage');
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (trimmed.length < 1 || trimmed.length > TEAM_NAME_MAX) throw new AppError('validation', 422);
  return db.transaction(async (tx) => {
    // Serialises name checks within the company so two concurrent creates can't both pass.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'teams:' + viewer.companyId}))`);
    const [taken] = await tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.companyId, viewer.companyId), sql`lower(${teams.name}) = lower(${trimmed})`))
      .limit(1);
    if (taken) throw new AppError('validation', 422);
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

export interface TeamListing {
  id: string;
  name: string;
  /** Active people only. */
  managers: Array<{ membershipId: string; name: string }>;
  members: Array<{ membershipId: string; name: string }>;
}

/** Every team of the company with its active managers and members, by name. Requires people.manage. */
export async function listTeams(db: Db, viewer: Viewer): Promise<TeamListing[]> {
  await assertCan(db, viewer, 'people.manage');
  const rows = await db
    .select({ id: teams.id, name: teams.name })
    .from(teams)
    .where(eq(teams.companyId, viewer.companyId))
    .orderBy(asc(teams.name), asc(teams.id));
  const people = (links: Array<{ teamId: string; membershipId: string; name: string }>) => {
    const by = new Map<string, Array<{ membershipId: string; name: string }>>();
    for (const l of links) {
      by.set(l.teamId, [...(by.get(l.teamId) ?? []), { membershipId: l.membershipId, name: l.name }]);
    }
    return by;
  };
  const memberLinks = await db
    .select({ teamId: teamMembers.teamId, membershipId: teamMembers.membershipId, name: users.name })
    .from(teamMembers)
    .innerJoin(
      memberships,
      and(eq(memberships.id, teamMembers.membershipId), eq(memberships.companyId, teamMembers.companyId)),
    )
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(teamMembers.companyId, viewer.companyId), eq(memberships.status, 'active')))
    .orderBy(asc(users.name), asc(users.id));
  const managerLinks = await db
    .select({ teamId: teamManagers.teamId, membershipId: teamManagers.membershipId, name: users.name })
    .from(teamManagers)
    .innerJoin(
      memberships,
      and(eq(memberships.id, teamManagers.membershipId), eq(memberships.companyId, teamManagers.companyId)),
    )
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(teamManagers.companyId, viewer.companyId), eq(memberships.status, 'active')))
    .orderBy(asc(users.name), asc(users.id));
  const members = people(memberLinks);
  const managers = people(managerLinks);
  return rows.map((r) => ({
    ...r,
    managers: managers.get(r.id) ?? [],
    members: members.get(r.id) ?? [],
  }));
}

/**
 * Replaces a team's managers and members in one transaction: both lists are checked (company,
 * manager role, active status) before anything is written, so a bad list changes nothing.
 * Deactivated members keep their team_members rows, so their history stays with the team.
 * One audit row, `team.updated`, carries both lists.
 */
export async function setTeamComposition(
  db: Db,
  viewer: Viewer,
  teamId: string,
  input: { managerIds: string[]; memberIds: string[] },
): Promise<void> {
  await assertCan(db, viewer, 'people.manage');
  await db.transaction(async (tx) => {
    const managerIds = [...new Set(input.managerIds)];
    const memberIds = [...new Set(input.memberIds)];
    const { rows } = await loadScope(tx, viewer, teamId, [...managerIds, ...memberIds]);
    const byId = new Map(rows.map((r) => [r.id, r]));
    if (managerIds.some((id) => byId.get(id)!.role === 'employee')) {
      throw new AppError('role_not_manager', 422);
    }
    if ([...managerIds, ...memberIds].some((id) => byId.get(id)!.status !== 'active')) {
      throw new AppError('validation', 422);
    }
    await tx
      .delete(teamManagers)
      .where(and(eq(teamManagers.teamId, teamId), eq(teamManagers.companyId, viewer.companyId)));
    if (managerIds.length > 0) {
      await tx
        .insert(teamManagers)
        .values(managerIds.map((membershipId) => ({ teamId, membershipId, companyId: viewer.companyId })));
    }
    const activeIds = (
      await tx
        .select({ id: memberships.id })
        .from(memberships)
        .where(and(eq(memberships.companyId, viewer.companyId), eq(memberships.status, 'active')))
    ).map((m) => m.id);
    if (activeIds.length > 0) {
      await tx
        .delete(teamMembers)
        .where(
          and(
            eq(teamMembers.teamId, teamId),
            eq(teamMembers.companyId, viewer.companyId),
            inArray(teamMembers.membershipId, activeIds),
          ),
        );
    }
    if (memberIds.length > 0) {
      await tx
        .insert(teamMembers)
        .values(memberIds.map((membershipId) => ({ teamId, membershipId, companyId: viewer.companyId })));
    }
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'team.updated',
      targetType: 'team',
      targetId: teamId,
      meta: { managerIds, memberIds },
    });
  });
}
