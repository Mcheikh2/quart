import { eq, getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, type Db } from '@/server/db/client';
import * as schema from '@/server/db/schema';
import { createTestDb } from './helpers/db';

const tables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable));

const opened: Db[] = [];
afterEach(async () => {
  while (opened.length) await closeDb(opened.pop()!);
});

async function pgCode(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.cause?.code ?? err.code ?? 'unknown';
  }
  return undefined;
}

/** The CHECK constraint a write broke, or undefined when it went through (any other error throws). */
async function brokenCheck(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    const err = ((e as { cause?: unknown }).cause ?? e) as { code?: string; constraint?: string };
    if (err.code !== '23514') throw e;
    return err.constraint ?? 'unnamed';
  }
  return undefined;
}

/** Companies on the trial plan need an end date (companies_trial_has_end). */
const TRIAL_END = new Date('2026-11-21T10:00:00Z');

async function seed() {
  const db = await createTestDb();
  opened.push(db);
  const [company] = await db
    .insert(schema.companies)
    .values({ name: 'Acme', trialEndsAt: TRIAL_END })
    .returning();
  const [other] = await db
    .insert(schema.companies)
    .values({ name: 'Other', trialEndsAt: TRIAL_END })
    .returning();
  const [user] = await db
    .insert(schema.users)
    .values({ email: 'a@acme.test', passwordHash: 'x', name: 'A', locale: 'fr' })
    .returning();
  const [membership] = await db
    .insert(schema.memberships)
    .values({ companyId: company!.id, userId: user!.id, role: 'owner', status: 'active' })
    .returning();
  const [project] = await db
    .insert(schema.projects)
    .values({ companyId: company!.id, name: 'P' })
    .returning();
  const [team] = await db
    .insert(schema.teams)
    .values({ companyId: company!.id, name: 'T' })
    .returning();
  return {
    db,
    company: company!,
    other: other!,
    user: user!,
    membership: membership!,
    project: project!,
    team: team!,
  };
}

const schedule = (companyId: string) => ({
  companyId,
  weekdays: [1, 2] as schema.ScheduleRow['weekdays'],
  startMinute: 540,
  endMinute: 1020,
});

describe('data model', () => {
  it('company scoping: every table except companies, users, sessions and admin_recovery_codes has company_id', () => {
    expect(tables).toHaveLength(18);
    for (const t of tables) {
      const name = getTableName(t);
      // companies is the tenant itself; users and sessions are not company-owned, and recovery
      // codes belong to a seller (a super-admin, who has no company)
      if (['companies', 'users', 'sessions', 'admin_recovery_codes'].includes(name)) continue;
      const cols = getTableColumns(t);
      expect(cols, name).toHaveProperty('companyId');
      const col = (cols as Record<string, { notNull: boolean }>).companyId!;
      expect(col.notNull, name).toBe(name !== 'audit_log');
    }
  });

  it('one running timer per membership', async () => {
    const { db, company, membership, project } = await seed();
    const base = {
      companyId: company.id,
      membershipId: membership.id,
      projectId: project.id,
      source: 'manual' as const,
      workDay: '2026-11-07',
    };
    await db.insert(schema.timeEntries).values({ ...base, startedAt: new Date('2026-11-07T08:00:00Z') });
    expect(
      await pgCode(db.insert(schema.timeEntries).values({ ...base, startedAt: new Date('2026-11-07T09:00:00Z') })),
    ).toBe('23505');
    await db.insert(schema.timeEntries).values({
      ...base,
      startedAt: new Date('2026-11-06T08:00:00Z'),
      endedAt: new Date('2026-11-06T09:00:00Z'),
    });
  });

  it('one company per user', async () => {
    const { db, user, other } = await seed();
    expect(
      await pgCode(
        db
          .insert(schema.memberships)
          .values({ companyId: other.id, userId: user.id, role: 'employee', status: 'active' }),
      ),
    ).toBe('23505');
  });

  it('CHECK: company settings ranges', async () => {
    const { db } = await seed();
    expect(
      await brokenCheck(
        db.insert(schema.companies).values({ name: 'X', trialEndsAt: TRIAL_END, screenshotsPer10Min: 4 }),
      ),
    ).toBe('companies_screenshots_per_10_min_range');
  });

  it('CHECK: seats must be >= 1 and a free plan needs seats', async () => {
    const { db } = await seed();
    const insert = (over: Partial<typeof schema.companies.$inferInsert>) =>
      brokenCheck(db.insert(schema.companies).values({ name: 'X', trialEndsAt: TRIAL_END, ...over }));
    expect(await insert({ seats: 0 })).toBe('companies_seats_positive');
    expect(await insert({ seats: -2 })).toBe('companies_seats_positive');
    expect(await insert({ plan: 'free' })).toBe('companies_free_has_seats');
    expect(await insert({ plan: 'free', seats: 0 })).toBe('companies_seats_positive');
    // null seats is unlimited on a trial or paid plan; the free plan always has a number
    expect(await insert({ plan: 'trial', seats: null })).toBeUndefined();
    expect(await insert({ plan: 'paid', billingPeriod: 'yearly' })).toBeUndefined();
    expect(await insert({ plan: 'paid', seats: 1 })).toBeUndefined();
    expect(await insert({ plan: 'free', seats: 5 })).toBeUndefined();
    // and an update can't take a free company's seats away
    const [free] = await db.insert(schema.companies).values({ name: 'F', plan: 'free', seats: 3 }).returning();
    expect(
      await brokenCheck(db.update(schema.companies).set({ seats: null }).where(eq(schema.companies.id, free!.id))),
    ).toBe('companies_free_has_seats');
  });

  it('CHECK: a trial company needs an end date', async () => {
    const { db } = await seed();
    const insert = (over: Partial<typeof schema.companies.$inferInsert>) =>
      brokenCheck(db.insert(schema.companies).values({ name: 'X', ...over }));
    // the column defaults alone are a trial with no end: refused
    expect(await insert({})).toBe('companies_trial_has_end');
    expect(await insert({ plan: 'trial', trialEndsAt: null })).toBe('companies_trial_has_end');
    expect(await insert({ trialEndsAt: TRIAL_END })).toBeUndefined();
    // off the trial plan, no date is needed
    expect(await insert({ plan: 'paid' })).toBeUndefined();
    expect(await insert({ plan: 'free', seats: 2 })).toBeUndefined();

    // a trial can't lose its end, and a company can't move onto the trial plan without one
    const byId = (id: string) => eq(schema.companies.id, id);
    const [trial] = await db.insert(schema.companies).values({ name: 'T', trialEndsAt: TRIAL_END }).returning();
    expect(await brokenCheck(db.update(schema.companies).set({ trialEndsAt: null }).where(byId(trial!.id)))).toBe(
      'companies_trial_has_end',
    );
    const [paid] = await db.insert(schema.companies).values({ name: 'P', plan: 'paid' }).returning();
    expect(await brokenCheck(db.update(schema.companies).set({ plan: 'trial' }).where(byId(paid!.id)))).toBe(
      'companies_trial_has_end',
    );
    expect(
      await brokenCheck(
        db.update(schema.companies).set({ plan: 'trial', trialEndsAt: TRIAL_END }).where(byId(paid!.id)),
      ),
    ).toBeUndefined();
  });

  it('CHECK: schedule minutes in 0-1439', async () => {
    const { db, company } = await seed();
    expect(
      await pgCode(
        db.insert(schema.schedules).values({ ...schedule(company.id), scope: 'company', startMinute: 1440 }),
      ),
    ).toBe('23514');
  });

  it('CHECK: schedule scope target', async () => {
    const { db, company, team, membership } = await seed();
    await db.insert(schema.schedules).values({ ...schedule(company.id), scope: 'company' });
    await db.insert(schema.schedules).values({ ...schedule(company.id), scope: 'team', teamId: team.id });
    await db
      .insert(schema.schedules)
      .values({ ...schedule(company.id), scope: 'member', membershipId: membership.id });
    expect(
      await pgCode(
        db.insert(schema.schedules).values({
          ...schedule(company.id),
          scope: 'team',
          teamId: team.id,
          membershipId: membership.id,
        }),
      ),
    ).toBe('23514');
    expect(
      await pgCode(db.insert(schema.schedules).values({ ...schedule(company.id), scope: 'member' })),
    ).toBe('23514');
  });

  it('CHECK: schedule weekdays are non-empty and within 1-7', async () => {
    const { db, company } = await seed();
    const bad = (w: number[]) =>
      pgCode(
        db
          .insert(schema.schedules)
          .values({ ...schedule(company.id), scope: 'company', weekdays: w as schema.ScheduleRow['weekdays'] }),
      );
    expect(await bad([])).toBe('23514');
    expect(await bad([0])).toBe('23514');
    expect(await bad([8])).toBe('23514');
  });

  it('CHECK: activity block seconds are consistent', async () => {
    const { db, company, membership, project } = await seed();
    const [entry] = await db
      .insert(schema.timeEntries)
      .values({
        companyId: company.id,
        membershipId: membership.id,
        projectId: project.id,
        source: 'desktop',
        workDay: '2026-11-07',
        startedAt: new Date('2026-11-07T08:00:00Z'),
      })
      .returning();
    const block = {
      companyId: company.id,
      membershipId: membership.id,
      timeEntryId: entry!.id,
      blockStart: new Date('2026-11-07T08:00:00Z'),
      workDay: '2026-11-07',
      trackedSeconds: 600,
      activeSeconds: 300,
      keyboardSeconds: 100,
      mouseSeconds: 200,
      idleSeconds: 0,
    };
    expect(
      await pgCode(
        db.insert(schema.activityBlocks).values({ ...block, trackedSeconds: 100, activeSeconds: 101 }),
      ),
    ).toBe('23514');
    expect(await pgCode(db.insert(schema.activityBlocks).values({ ...block, trackedSeconds: 601 }))).toBe(
      '23514',
    );
    await db.insert(schema.activityBlocks).values(block);
  });

  it('cross-tenant: time_entries cannot mix a company with another company membership', async () => {
    const { db, other, membership, project } = await seed();
    expect(
      await pgCode(
        db.insert(schema.timeEntries).values({
          companyId: other.id,
          membershipId: membership.id,
          projectId: project.id,
          source: 'manual',
          workDay: '2026-11-07',
          startedAt: new Date('2026-11-07T08:00:00Z'),
        }),
      ),
    ).toBe('23503');
  });

  it('cross-tenant: team_members cannot mix companies', async () => {
    const { db, other, membership, team, company } = await seed();
    expect(
      await pgCode(
        db.insert(schema.teamMembers).values({ teamId: team.id, membershipId: membership.id, companyId: other.id }),
      ),
    ).toBe('23503');
    await db
      .insert(schema.teamMembers)
      .values({ teamId: team.id, membershipId: membership.id, companyId: company.id });
  });

  it('a second pending invite for the same email in a company is rejected', async () => {
    const { db, company, user } = await seed();
    const invite = (hash: string) => ({
      companyId: company.id,
      email: 'new@acme.test',
      role: 'employee' as const,
      tokenHash: hash,
      invitedByUserId: user.id,
      expiresAt: new Date('2026-12-01T00:00:00Z'),
    });
    await db.insert(schema.invites).values(invite('h1'));
    expect(await pgCode(db.insert(schema.invites).values(invite('h2')))).toBe('23505');
    expect(
      await pgCode(db.insert(schema.invites).values({ ...invite('h3'), email: 'New@acme.test' })),
    ).toBe('23514');
  });
});
