import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, type Db } from '@/server/db/client';
import { teams } from '@/server/db/schema';
import {
  assertCan,
  managedMembershipIds,
  roleCan,
  visibleMembershipIds,
  type Action,
} from '@/server/permissions';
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

describe('permissions', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(() => closeDb(db));

  async function world() {
    const company = await insertCompany(db);
    const mk = async (
      role: 'owner' | 'admin' | 'manager' | 'employee',
      status: 'active' | 'deactivated' = 'active',
    ) => insertMembership(db, company.id, (await insertUser(db)).id, role, status);
    const owner = await mk('owner');
    const admin = await mk('admin');
    const manager = await mk('manager');
    const a = await mk('employee');
    const b = await mk('employee');
    const gone = await mk('employee', 'deactivated');
    const team = await insertTeam(db, company.id, 'Support');
    await addTeamMember(db, team, a.id);
    await addTeamMember(db, team, gone.id);
    await addTeamManager(db, team, manager.id);
    // an admin listed as team manager must not change anything
    await addTeamManager(db, team, admin.id);
    const other = await insertCompany(db);
    const otherM = await insertMembership(db, other.id, (await insertUser(db)).id, 'owner');
    const v = {
      owner: viewerFor(owner),
      admin: viewerFor(admin),
      manager: viewerFor(manager),
      a: viewerFor(a),
      b: viewerFor(b),
    };
    return { v, m: { owner, admin, manager, a, b, gone, otherM } };
  }

  async function can(
    viewer: ReturnType<typeof viewerFor>,
    action: Action,
    target?: string,
  ): Promise<boolean> {
    try {
      await assertCan(db, viewer, action, target);
      return true;
    } catch (e) {
      expect(e).toMatchObject({ code: 'forbidden', status: 403 });
      return false;
    }
  }

  it('member.viewData', async () => {
    const { v, m } = await world();
    const rows: [keyof typeof v, string, boolean][] = [
      ['owner', m.a.id, true],
      ['owner', m.b.id, true],
      ['admin', m.b.id, true],
      ['manager', m.a.id, true],
      ['manager', m.gone.id, true],
      ['manager', m.b.id, false],
      ['manager', m.manager.id, true],
      ['b', m.b.id, true],
      ['b', m.a.id, false],
      ['a', m.a.id, true],
    ];
    for (const [who, target, ok] of rows)
      expect(await can(v[who], 'member.viewData', target), `${who} -> ${target}`).toBe(ok);
  });

  it('time.edit is owner/admin only', async () => {
    const { v, m } = await world();
    expect(await can(v.owner, 'time.edit', m.a.id)).toBe(true);
    expect(await can(v.admin, 'time.edit', m.b.id)).toBe(true);
    expect(await can(v.manager, 'time.edit', m.a.id)).toBe(false);
    expect(await can(v.a, 'time.edit', m.a.id)).toBe(false);
  });

  it('approvals.decide', async () => {
    const { v, m } = await world();
    expect(await can(v.owner, 'approvals.decide', m.b.id)).toBe(true);
    expect(await can(v.admin, 'approvals.decide', m.a.id)).toBe(true);
    expect(await can(v.manager, 'approvals.decide', m.a.id)).toBe(true);
    expect(await can(v.manager, 'approvals.decide', m.b.id)).toBe(false);
    expect(await can(v.manager, 'approvals.decide', m.manager.id)).toBe(false);
    expect(await can(v.manager, 'approvals.decide')).toBe(true);
    expect(await can(v.a, 'approvals.decide', m.a.id)).toBe(false);
    expect(await can(v.owner, 'approvals.decide', m.otherM.id)).toBe(false);
  });

  it('role-only actions', async () => {
    const { v } = await world();
    const table: [Action, Record<keyof typeof v, boolean>][] = [
      ['projects.manage', { owner: true, admin: true, manager: true, a: false, b: false }],
      ['people.manage', { owner: true, admin: true, manager: false, a: false, b: false }],
      ['settings.manage', { owner: true, admin: true, manager: false, a: false, b: false }],
      ['billing.manage', { owner: true, admin: false, manager: false, a: false, b: false }],
      ['board.view', { owner: true, admin: true, manager: true, a: true, b: true }],
    ];
    for (const [action, exp] of table)
      for (const who of Object.keys(exp) as (keyof typeof v)[])
        expect(await can(v[who], action), `${action} ${who}`).toBe(exp[who]);
  });

  it('visibleMembershipIds / managedMembershipIds', async () => {
    const { v, m } = await world();
    const all = [m.owner, m.admin, m.manager, m.a, m.b, m.gone].map((x) => x.id).sort();
    expect((await visibleMembershipIds(db, v.owner)).sort()).toEqual(all);
    expect((await visibleMembershipIds(db, v.admin)).sort()).toEqual(all);
    expect((await visibleMembershipIds(db, v.manager)).sort()).toEqual(
      [m.manager.id, m.a.id, m.gone.id].sort(),
    );
    expect(await visibleMembershipIds(db, v.b)).toEqual([m.b.id]);
    expect([...(await managedMembershipIds(db, v.manager))].sort()).toEqual(
      [m.a.id, m.gone.id].sort(),
    );
    expect((await managedMembershipIds(db, v.owner)).size).toBe(0);
    expect((await managedMembershipIds(db, v.admin)).size).toBe(0);
  });

  it('cross-company is forbidden and never visible', async () => {
    const { v, m } = await world();
    for (const action of ['member.viewData', 'time.edit', 'approvals.decide'] as const)
      expect(await can(v.owner, action, m.otherM.id)).toBe(false);
    expect(await visibleMembershipIds(db, v.owner)).not.toContain(m.otherM.id);
    expect(await can(v.owner, 'member.viewData', '00000000-0000-0000-0000-000000000000')).toBe(
      false,
    );
  });

  it('manager who sits in their own managed team cannot decide on themselves', async () => {
    const { v, m } = await world();
    const [team] = await db.select().from(teams);
    await addTeamMember(db, team!, m.manager.id);
    expect(await can(v.manager, 'approvals.decide', m.manager.id)).toBe(false);
    expect(await can(v.manager, 'approvals.decide', m.a.id)).toBe(true);
    expect(await can(v.manager, 'member.viewData', m.manager.id)).toBe(true);
  });

  it('target on a role-only action must be in the viewer company', async () => {
    const { v, m } = await world();
    expect(await can(v.owner, 'people.manage', m.otherM.id)).toBe(false);
    expect(await can(v.owner, 'people.manage', 'not-a-uuid')).toBe(false);
    expect(await can(v.owner, 'people.manage', m.b.id)).toBe(true);
    expect(await can(v.manager, 'projects.manage', m.otherM.id)).toBe(false);
  });

  it('no target = role capability only', async () => {
    const { v } = await world();
    for (const who of ['owner', 'admin', 'manager', 'a', 'b'] as const)
      expect(await can(v[who], 'member.viewData')).toBe(true);
    expect(await can(v.owner, 'time.edit')).toBe(true);
    expect(await can(v.manager, 'time.edit')).toBe(false);
    expect(await can(v.manager, 'approvals.decide')).toBe(true);
    expect(await can(v.a, 'approvals.decide')).toBe(false);
  });
});

describe('roleCan', () => {
  it('answers role capability without a database, as assertCan does without a target', () => {
    const nav = (role: 'owner' | 'admin' | 'manager' | 'employee') =>
      (['people.manage', 'projects.manage', 'settings.manage'] as const).filter((a) =>
        roleCan(role, a),
      );
    expect(nav('owner')).toEqual(['people.manage', 'projects.manage', 'settings.manage']);
    expect(nav('admin')).toEqual(['people.manage', 'projects.manage', 'settings.manage']);
    expect(nav('manager')).toEqual(['projects.manage']);
    expect(nav('employee')).toEqual([]);
    expect(roleCan('employee', 'board.view')).toBe(true);
  });
});
