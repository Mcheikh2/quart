import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, type Db } from '@/server/db/client';
import { deactivateMember, listDeactivationDates } from '@/server/members';
import {
  archiveProject,
  archiveTask,
  createProject,
  createTask,
  listProjectsForManagement,
} from '@/server/projects';
import { eq } from 'drizzle-orm';
import { auditLog, teamManagers, teamMembers } from '@/server/db/schema';
import { listTeams, setTeamComposition } from '@/server/teams';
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

describe('listings for the management pages', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  async function world() {
    const company = await insertCompany(db);
    const other = await insertCompany(db, { name: 'Other' });
    const mk = async (c: { id: string }, role: 'owner' | 'manager' | 'employee', name: string) => {
      const m = await insertMembership(db, c.id, (await insertUser(db, { name })).id, role);
      return { m, viewer: viewerFor(m) };
    };
    return {
      company,
      owner: await mk(company, 'owner', 'Olive'),
      manager: await mk(company, 'manager', 'Mia'),
      emp: await mk(company, 'employee', 'Eve'),
      foreign: await mk(other, 'owner', 'Fred'),
    };
  }

  it('listProjectsForManagement: active first, archived last, archived tasks hidden, scoped, gated', async () => {
    const { owner, manager, emp, foreign } = await world();
    const now = new Date();
    const web = (await createProject(db, owner.viewer, 'Website')).projectId;
    const app = (await createProject(db, owner.viewer, 'App')).projectId;
    const old = (await createProject(db, owner.viewer, 'Aardvark')).projectId;
    const t1 = (await createTask(db, owner.viewer, web, 'Build')).taskId;
    await createTask(db, owner.viewer, web, 'Design');
    await archiveTask(db, owner.viewer, t1, now);
    await archiveProject(db, owner.viewer, old, now);
    await createProject(db, foreign.viewer, 'Foreign');

    const list = await listProjectsForManagement(db, manager.viewer);
    expect(list.map((p) => [p.name, p.archived])).toEqual([
      ['App', false],
      ['Website', false],
      ['Aardvark', true],
    ]);
    expect(list.find((p) => p.id === app)!.tasks).toEqual([]);
    const website = list.find((p) => p.id === web)!;
    expect(website.tasks.map((t) => t.name)).toEqual(['Design']);
    expect(website.archivedTaskCount).toBe(1);
    await expect(listProjectsForManagement(db, emp.viewer)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('listTeams: active people only, by name; people.manage only', async () => {
    const { company, owner, manager, emp } = await world();
    const gone = await insertMembership(db, company.id, (await insertUser(db, { name: 'Gus' })).id, 'employee');
    const team = await insertTeam(db, company.id, 'Support');
    await insertTeam(db, company.id, 'Design');
    await addTeamManager(db, team, manager.m.id);
    await addTeamMember(db, team, emp.m.id);
    await addTeamMember(db, team, gone.id);
    await deactivateMember(db, owner.viewer, gone.id, new Date());

    const list = await listTeams(db, owner.viewer);
    expect(list.map((x) => x.name)).toEqual(['Design', 'Support']);
    const support = list[1]!;
    expect(support.managers.map((p) => p.name)).toEqual(['Mia']);
    expect(support.members.map((p) => p.name)).toEqual(['Eve']);
    await expect(listTeams(db, manager.viewer)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('listDeactivationDates: when each member was deactivated', async () => {
    const { company, owner } = await world();
    const gone = await insertMembership(db, company.id, (await insertUser(db)).id, 'employee');
    const before = Date.now();
    await deactivateMember(db, owner.viewer, gone.id, new Date());
    const dates = await listDeactivationDates(db, owner.viewer);
    expect(dates.size).toBe(1);
    expect(dates.get(gone.id)!.getTime()).toBeGreaterThanOrEqual(before - 5000);
  });

  it('setTeamComposition: one transaction, deactivated links survive, foreign ids not_found', async () => {
    const { company, owner, manager, emp, foreign } = await world();
    const gone = await insertMembership(db, company.id, (await insertUser(db, { name: 'Gus' })).id, 'employee');
    const team = await insertTeam(db, company.id, 'Support');
    await addTeamMember(db, team, gone.id);
    await addTeamMember(db, team, emp.m.id);
    await deactivateMember(db, owner.viewer, gone.id, new Date());
    await addTeamManager(db, team, owner.m.id);

    // A bad member list (deactivated person) writes nothing, managers included.
    await expect(
      setTeamComposition(db, owner.viewer, team.id, { managerIds: [manager.m.id], memberIds: [gone.id] }),
    ).rejects.toMatchObject({ code: 'validation' });
    // An employee as manager is refused before any write.
    await expect(
      setTeamComposition(db, owner.viewer, team.id, { managerIds: [emp.m.id], memberIds: [] }),
    ).rejects.toMatchObject({ code: 'role_not_manager' });
    // Another company's ids are not_found.
    await expect(
      setTeamComposition(db, owner.viewer, team.id, { managerIds: [], memberIds: [foreign.m.id] }),
    ).rejects.toMatchObject({ code: 'not_found' });
    const untouched = await db.select().from(teamManagers).where(eq(teamManagers.teamId, team.id));
    expect(untouched.map((r) => r.membershipId)).toEqual([owner.m.id]);

    await setTeamComposition(db, owner.viewer, team.id, {
      managerIds: [manager.m.id],
      memberIds: [manager.m.id],
    });
    const managers = await db.select().from(teamManagers).where(eq(teamManagers.teamId, team.id));
    expect(managers.map((r) => r.membershipId)).toEqual([manager.m.id]);
    const members = await db.select().from(teamMembers).where(eq(teamMembers.teamId, team.id));
    expect(members.map((r) => r.membershipId).sort()).toEqual([gone.id, manager.m.id].sort());
    const audits = await db.select().from(auditLog).where(eq(auditLog.action, 'team.updated'));
    expect(audits).toHaveLength(1);
    await expect(
      setTeamComposition(db, manager.viewer, team.id, { managerIds: [], memberIds: [] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
});
