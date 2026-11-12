import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real per-member lock, watched: deactivation must take the one tracking writes take.
vi.mock('@/server/time-entries', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/server/time-entries')>();
  return { ...real, lockMember: vi.fn(real.lockMember) };
});

import { createSession } from '@/server/auth/sessions';
import { viewerFromToken } from '@/server/auth/viewer';
import { closeDb, type Db } from '@/server/db/client';
import {
  auditLog,
  memberships,
  projects,
  teamManagers,
  teamMembers,
  teams,
  timeEntries,
} from '@/server/db/schema';
import { changeRole, deactivateMember, listMembers } from '@/server/members';
import { createTeam, setTeamManagers, setTeamMembers } from '@/server/teams';
import { lockMember } from '@/server/time-entries';
import { createTestDb } from './helpers/db';
import {
  addTeamManager,
  addTeamMember,
  insertCompany,
  insertMembership,
  insertTeam,
  insertUser,
  viewerFor,
} from './helpers/factories';

const NOW = new Date('2026-11-07T10:00:00Z');

async function expectCode(p: Promise<unknown>, code: string, status?: number) {
  await expect(p).rejects.toMatchObject(status ? { code, status } : { code });
}

describe('teams, roles, deactivation', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  async function seed() {
    const company = await insertCompany(db);
    const other = await insertCompany(db, { name: 'Other' });
    const mk = async (
      c: { id: string },
      role: 'owner' | 'admin' | 'manager' | 'employee',
      name: string,
    ) => {
      const user = await insertUser(db, { name });
      const m = await insertMembership(db, c.id, user.id, role);
      return { user, m };
    };
    const owner = await mk(company, 'owner', 'Olive');
    const admin = await mk(company, 'admin', 'Adam');
    const manager = await mk(company, 'manager', 'Mia');
    const emp = await mk(company, 'employee', 'Eve');
    const foreign = await mk(other, 'employee', 'Fred');
    const foreignTeam = await insertTeam(db, other.id, 'Foreign');
    return { company, other, owner, admin, manager, emp, foreign, foreignTeam };
  }

  it('creates a team and audits it', async () => {
    const s = await seed();
    const { teamId } = await createTeam(db, viewerFor(s.admin.m), 'Ops');
    const [row] = await db.select().from(auditLog).where(eq(auditLog.action, 'team.created'));
    expect(row).toMatchObject({ targetId: teamId, companyId: s.company.id });
    await expectCode(createTeam(db, viewerFor(s.emp.m), 'X'), 'forbidden');
    await expectCode(createTeam(db, viewerFor(s.admin.m), '  '), 'validation');
  });

  it('team names: trimmed, 1 to 120 characters, one per name in the company whatever the case', async () => {
    const s = await seed();
    const v = viewerFor(s.admin.m);
    const { teamId } = await createTeam(db, v, '  Support client  ');
    expect((await db.select().from(teams).where(eq(teams.id, teamId)))[0]!.name).toBe('Support client');
    await expectCode(createTeam(db, v, 'Support client'), 'validation', 422);
    await expectCode(createTeam(db, v, ' SUPPORT CLIENT '), 'validation', 422);
    await expectCode(createTeam(db, v, 'é'.repeat(121)), 'validation', 422);
    await createTeam(db, v, 'é'.repeat(120));
    // the other company's "Foreign" team doesn't take the name here
    await createTeam(db, v, 'foreign');
    expect(await db.select().from(teams).where(eq(teams.companyId, s.company.id))).toHaveLength(3);
  });

  it('manager assignment requires manager role', async () => {
    const s = await seed();
    const v = viewerFor(s.admin.m);
    const { teamId } = await createTeam(db, v, 'Ops');
    await expectCode(setTeamManagers(db, v, teamId, [s.emp.m.id]), 'role_not_manager');
    await setTeamManagers(db, v, teamId, [s.manager.m.id, s.admin.m.id]);
    const rows = await db.select().from(teamManagers).where(eq(teamManagers.teamId, teamId));
    expect(rows.map((r) => r.membershipId).sort()).toEqual([s.manager.m.id, s.admin.m.id].sort());
    await setTeamManagers(db, v, teamId, [s.manager.m.id]);
    expect(await db.select().from(teamManagers).where(eq(teamManagers.teamId, teamId))).toHaveLength(1);
    expect(
      await db.select().from(auditLog).where(eq(auditLog.action, 'team.managers_set')),
    ).toHaveLength(2);
  });

  it('setTeamMembers replaces the set, rejects deactivated members', async () => {
    const s = await seed();
    const v = viewerFor(s.admin.m);
    const { teamId } = await createTeam(db, v, 'Ops');
    await setTeamMembers(db, v, teamId, [s.emp.m.id, s.manager.m.id]);
    await setTeamMembers(db, v, teamId, [s.emp.m.id]);
    const rows = await db.select().from(teamMembers).where(eq(teamMembers.teamId, teamId));
    expect(rows.map((r) => r.membershipId)).toEqual([s.emp.m.id]);
    const gone = await insertMembership(
      db,
      s.company.id,
      (await insertUser(db)).id,
      'employee',
      'deactivated',
    );
    await expectCode(setTeamMembers(db, v, teamId, [gone.id]), 'validation');
    expect(
      await db.select().from(auditLog).where(eq(auditLog.action, 'team.members_set')),
    ).toHaveLength(2);
  });

  it('validates role and status at call time, inside the transaction', async () => {
    const s = await seed();
    const v = viewerFor(s.admin.m);
    const { teamId } = await createTeam(db, v, 'Ops');
    await setTeamManagers(db, v, teamId, [s.manager.m.id]);
    await changeRole(db, v, s.manager.m.id, 'employee');
    await expectCode(setTeamManagers(db, v, teamId, [s.manager.m.id]), 'role_not_manager');
    await deactivateMember(db, v, s.emp.m.id, NOW);
    await expectCode(setTeamMembers(db, v, teamId, [s.emp.m.id]), 'validation');
    expect(await db.select().from(teamManagers)).toHaveLength(0);
    expect(await db.select().from(teamMembers)).toHaveLength(0);
  });

  it('ids from another company', async () => {
    const s = await seed();
    const v = viewerFor(s.admin.m);
    const { teamId } = await createTeam(db, v, 'Ops');
    await expectCode(setTeamMembers(db, v, s.foreignTeam.id, [s.emp.m.id]), 'not_found', 404);
    await expectCode(setTeamManagers(db, v, s.foreignTeam.id, []), 'not_found', 404);
    await expectCode(setTeamMembers(db, v, teamId, [s.foreign.m.id]), 'not_found', 404);
    await expectCode(setTeamManagers(db, v, teamId, [s.foreign.m.id]), 'not_found', 404);
    await expectCode(changeRole(db, v, s.foreign.m.id, 'admin'), 'forbidden', 403);
    await expectCode(deactivateMember(db, v, s.foreign.m.id, NOW), 'forbidden', 403);
    const [f] = await db.select().from(memberships).where(eq(memberships.id, s.foreign.m.id));
    expect(f).toMatchObject({ role: 'employee', status: 'active' });
  });

  it('admin cannot make an owner', async () => {
    const s = await seed();
    const v = viewerFor(s.admin.m);
    await expectCode(changeRole(db, v, s.emp.m.id, 'owner'), 'forbidden');
    await expectCode(changeRole(db, v, s.owner.m.id, 'admin'), 'forbidden');
    await changeRole(db, viewerFor(s.owner.m), s.emp.m.id, 'owner');
  });

  it('cannot demote last owner', async () => {
    const s = await seed();
    await expectCode(changeRole(db, viewerFor(s.owner.m), s.owner.m.id, 'admin'), 'last_owner');
    await changeRole(db, viewerFor(s.owner.m), s.emp.m.id, 'owner');
    await changeRole(db, viewerFor(s.owner.m), s.owner.m.id, 'admin');
  });

  it('audit row written for role change', async () => {
    const s = await seed();
    await changeRole(db, viewerFor(s.admin.m), s.emp.m.id, 'manager');
    const [row] = await db.select().from(auditLog).where(eq(auditLog.action, 'member.role_changed'));
    expect(row).toMatchObject({ targetId: s.emp.m.id, actorUserId: s.admin.user.id });
    expect(row!.meta).toEqual({ from: 'employee', to: 'manager' });
  });

  it('demoting a manager removes them from team_managers', async () => {
    const s = await seed();
    const team = await insertTeam(db, s.company.id, 'Ops');
    await addTeamManager(db, team, s.manager.m.id);
    await changeRole(db, viewerFor(s.admin.m), s.manager.m.id, 'employee');
    expect(await db.select().from(teamManagers)).toHaveLength(0);
  });

  it('deactivate revokes sessions and stops timer', async () => {
    const s = await seed();
    const { token } = await createSession(db, s.emp.user.id, { kind: 'device', now: NOW });
    expect(await viewerFromToken(db, token, NOW)).not.toBeNull();
    const [project] = await db
      .insert(projects)
      .values({ companyId: s.company.id, name: 'P' })
      .returning();
    await db.insert(timeEntries).values({
      companyId: s.company.id,
      membershipId: s.emp.m.id,
      projectId: project!.id,
      source: 'desktop',
      workDay: '2026-11-07',
      startedAt: new Date('2026-11-07T08:00:00Z'),
    });
    const team = await insertTeam(db, s.company.id, 'Ops');
    await addTeamMember(db, team, s.emp.m.id);
    await addTeamManager(db, team, s.manager.m.id);

    await deactivateMember(db, viewerFor(s.admin.m), s.emp.m.id, NOW);
    expect(await viewerFromToken(db, token, NOW)).toBeNull();
    const [entry] = await db
      .select()
      .from(timeEntries)
      .where(eq(timeEntries.membershipId, s.emp.m.id));
    expect(entry!.endedAt).toEqual(NOW);
    const [m] = await db.select().from(memberships).where(eq(memberships.id, s.emp.m.id));
    expect(m!.status).toBe('deactivated');
    expect(
      await db.select().from(teamMembers).where(eq(teamMembers.membershipId, s.emp.m.id)),
    ).toHaveLength(1);
    expect(
      await db.select().from(auditLog).where(eq(auditLog.action, 'member.deactivated')),
    ).toHaveLength(1);

    await deactivateMember(db, viewerFor(s.admin.m), s.manager.m.id, NOW);
    expect(
      await db.select().from(teamManagers).where(eq(teamManagers.membershipId, s.manager.m.id)),
    ).toHaveLength(0);
  });

  it('deactivation closes a forgotten timer like the tracking API: 24 h after its start, under the member lock', async () => {
    const s = await seed();
    const [project] = await db
      .insert(projects)
      .values({ companyId: s.company.id, name: 'P' })
      .returning();
    const startedAt = new Date(NOW.getTime() - 72 * 3_600_000);
    await db.insert(timeEntries).values({
      companyId: s.company.id,
      membershipId: s.emp.m.id,
      projectId: project!.id,
      source: 'desktop',
      workDay: '2026-11-04',
      startedAt,
    });
    vi.mocked(lockMember).mockClear();
    await deactivateMember(db, viewerFor(s.admin.m), s.emp.m.id, NOW);
    const [entry] = await db
      .select()
      .from(timeEntries)
      .where(eq(timeEntries.membershipId, s.emp.m.id));
    expect(entry!.endedAt).toEqual(new Date(startedAt.getTime() + 24 * 3_600_000));
    // the same advisory lock as every tracking write of that member
    expect(lockMember).toHaveBeenCalledWith(expect.anything(), s.emp.m.id);
  });

  it('cannot deactivate self or the last owner; admin cannot deactivate an owner', async () => {
    const s = await seed();
    await expectCode(deactivateMember(db, viewerFor(s.admin.m), s.admin.m.id, NOW), 'validation');
    await expectCode(deactivateMember(db, viewerFor(s.admin.m), s.owner.m.id, NOW), 'forbidden');
    await expectCode(deactivateMember(db, viewerFor(s.owner.m), s.owner.m.id, NOW), 'validation');
    const o2 = await insertMembership(db, s.company.id, (await insertUser(db)).id, 'owner');
    await deactivateMember(db, viewerFor(o2), s.owner.m.id, NOW);
    // o2 is now the only active owner and nobody else may deactivate them
    await expectCode(deactivateMember(db, viewerFor(s.admin.m), o2.id, NOW), 'forbidden');
  });

  it('last_owner guard holds when the only owner is the target of a role change by themselves', async () => {
    const s = await seed();
    // a deactivated owner does not count as an active owner
    const dead = await insertMembership(db, s.company.id, (await insertUser(db)).id, 'owner', 'deactivated');
    expect(dead.status).toBe('deactivated');
    await expectCode(changeRole(db, viewerFor(s.owner.m), s.owner.m.id, 'employee'), 'last_owner');
  });

  it('listMembers sorted by name with team names', async () => {
    const s = await seed();
    const tb = await insertTeam(db, s.company.id, 'Beta');
    const ta = await insertTeam(db, s.company.id, 'Alpha');
    await addTeamMember(db, tb, s.emp.m.id);
    await addTeamMember(db, ta, s.emp.m.id);
    const list = await listMembers(db, viewerFor(s.admin.m));
    expect(list.map((m) => m.name)).toEqual(['Adam', 'Eve', 'Mia', 'Olive']);
    expect(list.find((m) => m.name === 'Eve')).toMatchObject({
      membershipId: s.emp.m.id,
      role: 'employee',
      status: 'active',
      teams: ['Alpha', 'Beta'],
    });
    await expectCode(listMembers(db, viewerFor(s.manager.m)), 'forbidden');
  });
});
