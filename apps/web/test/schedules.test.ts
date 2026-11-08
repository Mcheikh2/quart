import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Schedule } from '@quart/shared';
import { closeDb, type Db } from '@/server/db/client';
import { schedules, teams } from '@/server/db/schema';
import {
  scheduleForMembership,
  schedulesForMemberships,
  timezoneForMembership,
} from '@/server/schedules';
import { createTestDb } from './helpers/db';
import { addTeamMember, insertCompany, insertMembership, insertUser } from './helpers/factories';

const office: Schedule = { weekdays: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1080 };
const early: Schedule = { weekdays: [1, 2, 3, 4, 5], startMinute: 420, endMinute: 900 };
const late: Schedule = { weekdays: [1, 2, 3, 4, 5, 6], startMinute: 780, endMinute: 1320 };
const night: Schedule = { weekdays: [1, 2, 3, 4, 5, 6, 7], startMinute: 1320, endMinute: 360 };

describe('schedules', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  async function world() {
    const company = await insertCompany(db, { timezone: 'Africa/Tunis' });
    const membership = await insertMembership(db, company.id, (await insertUser(db)).id);
    return { company, membership };
  }

  async function team(companyId: string, name: string, createdAt: string) {
    const [row] = await db
      .insert(teams)
      .values({ companyId, name, createdAt: new Date(createdAt) })
      .returning();
    return row!;
  }

  async function addSchedule(
    companyId: string,
    target:
      | { scope: 'company' }
      | { scope: 'team'; teamId: string }
      | { scope: 'member'; membershipId: string },
    s: Schedule,
  ) {
    await db.insert(schedules).values({ companyId, ...target, ...s });
  }

  it('no schedule at any level gives null', async () => {
    const { company, membership } = await world();
    expect(await scheduleForMembership(db, company.id, membership.id)).toBeNull();
  });

  it('member beats team beats company', async () => {
    const { company, membership } = await world();
    await addSchedule(company.id, { scope: 'company' }, office);
    expect(await scheduleForMembership(db, company.id, membership.id)).toEqual(office);

    const t = await team(company.id, 'Support', '2026-01-01T00:00:00Z');
    await addTeamMember(db, t, membership.id);
    await addSchedule(company.id, { scope: 'team', teamId: t.id }, early);
    expect(await scheduleForMembership(db, company.id, membership.id)).toEqual(early);

    await addSchedule(company.id, { scope: 'member', membershipId: membership.id }, night);
    expect(await scheduleForMembership(db, company.id, membership.id)).toEqual(night);
  });

  it('the oldest of my teams wins, whatever the insert order', async () => {
    const { company, membership } = await world();
    const newer = await team(company.id, 'B', '2026-03-01T00:00:00Z');
    const older = await team(company.id, 'A', '2026-02-01T00:00:00Z');
    await addTeamMember(db, newer, membership.id);
    await addTeamMember(db, older, membership.id);
    await addSchedule(company.id, { scope: 'team', teamId: newer.id }, late);
    await addSchedule(company.id, { scope: 'team', teamId: older.id }, early);
    expect(await scheduleForMembership(db, company.id, membership.id)).toEqual(early);
  });

  it("ignores teams I'm not in, other members and other companies", async () => {
    const { company, membership } = await world();
    const colleague = await insertMembership(db, company.id, (await insertUser(db)).id);
    const notMine = await team(company.id, 'Ops', '2026-01-01T00:00:00Z');
    await addTeamMember(db, notMine, colleague.id);
    await addSchedule(company.id, { scope: 'team', teamId: notMine.id }, late);
    await addSchedule(company.id, { scope: 'member', membershipId: colleague.id }, night);

    const elsewhere = await insertCompany(db);
    await addSchedule(elsewhere.id, { scope: 'company' }, early);

    expect(await scheduleForMembership(db, company.id, membership.id)).toBeNull();
    await addSchedule(company.id, { scope: 'company' }, office);
    expect(await scheduleForMembership(db, company.id, membership.id)).toEqual(office);

    // scoped by the company asked for: my own member schedule doesn't leak into another company
    await addSchedule(company.id, { scope: 'member', membershipId: membership.id }, night);
    expect(await scheduleForMembership(db, elsewhere.id, membership.id)).toEqual(early);
  });

  it('batched lookup gives each member the same schedule as the single lookup', async () => {
    const { company, membership: own } = await world();
    const mk = async () => insertMembership(db, company.id, (await insertUser(db)).id);
    const [inTeams, inNewTeam, plain] = [await mk(), await mk(), await mk()];
    await addSchedule(company.id, { scope: 'company' }, office);
    const older = await team(company.id, 'A', '2026-02-01T00:00:00Z');
    const newer = await team(company.id, 'B', '2026-03-01T00:00:00Z');
    await addSchedule(company.id, { scope: 'team', teamId: newer.id }, late);
    await addSchedule(company.id, { scope: 'team', teamId: older.id }, early);
    await addTeamMember(db, newer, inTeams.id);
    await addTeamMember(db, older, inTeams.id);
    await addTeamMember(db, newer, inNewTeam.id);
    await addTeamMember(db, newer, own.id);
    await addSchedule(company.id, { scope: 'member', membershipId: own.id }, night);
    const elsewhere = await insertCompany(db);
    await addSchedule(elsewhere.id, { scope: 'company' }, late);

    const ids = [own.id, inTeams.id, inNewTeam.id, plain.id];
    const batched = await schedulesForMemberships(db, company.id, ids);
    expect([...batched.keys()].sort()).toEqual([...ids].sort());
    expect(batched.get(own.id)).toEqual(night);
    expect(batched.get(inTeams.id)).toEqual(early);
    expect(batched.get(inNewTeam.id)).toEqual(late);
    expect(batched.get(plain.id)).toEqual(office);
    for (const id of ids) {
      expect(batched.get(id)).toEqual(await scheduleForMembership(db, company.id, id));
    }
    expect((await schedulesForMemberships(db, company.id, [])).size).toBe(0);
    expect((await schedulesForMemberships(db, elsewhere.id, [plain.id])).get(plain.id)).toEqual(late);
  });

  it('time zone: member override, else company', async () => {
    const company = await insertCompany(db, { timezone: 'Europe/Paris' });
    const plain = await insertMembership(db, company.id, (await insertUser(db, { timezone: null })).id);
    const remote = await insertMembership(
      db,
      company.id,
      (await insertUser(db, { timezone: 'Africa/Tunis' })).id,
    );
    expect(await timezoneForMembership(db, company.id, plain.id)).toBe('Europe/Paris');
    expect(await timezoneForMembership(db, company.id, remote.id)).toBe('Africa/Tunis');
  });

  it('time zone: a membership of another company is not_found', async () => {
    const company = await insertCompany(db, { timezone: 'Europe/Paris' });
    const elsewhere = await insertCompany(db, { timezone: 'Asia/Tokyo' });
    const stranger = await insertMembership(db, elsewhere.id, (await insertUser(db)).id);
    await expect(timezoneForMembership(db, company.id, stranger.id)).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
    expect(await timezoneForMembership(db, elsewhere.id, stranger.id)).toBe('Asia/Tokyo');
  });
});
