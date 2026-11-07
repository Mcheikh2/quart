import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import * as schema from '@/server/db/schema';
import { createTestDb } from './helpers/db';

const tables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable));

async function pgCode(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; cause?: { code?: string } };
    return err.cause?.code ?? err.code ?? 'unknown';
  }
  return undefined;
}

async function seed() {
  const db = await createTestDb();
  const [company] = await db.insert(schema.companies).values({ name: 'Acme' }).returning();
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
  return { db, company: company!, user: user!, membership: membership!, project: project! };
}

describe('data model', () => {
  it('company scoping: every table except companies, users and sessions has company_id', () => {
    expect(tables.length).toBeGreaterThanOrEqual(15);
    for (const t of tables) {
      const name = getTableName(t);
      // companies is the tenant itself; users and sessions are not company-owned
      if (name === 'companies' || name === 'users' || name === 'sessions') continue;
      expect(getTableColumns(t), name).toHaveProperty('companyId');
    }
    expect(getTableColumns(schema.auditLog).companyId.notNull).toBe(false);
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
    const { db, user } = await seed();
    const [other] = await db.insert(schema.companies).values({ name: 'Other' }).returning();
    expect(
      await pgCode(
        db
          .insert(schema.memberships)
          .values({ companyId: other!.id, userId: user.id, role: 'employee', status: 'active' }),
      ),
    ).toBe('23505');
  });

  it('CHECK constraints reject out-of-range values', async () => {
    const { db, company } = await seed();
    expect(
      await pgCode(
        db.insert(schema.schedules).values({
          companyId: company.id,
          scope: 'company',
          weekdays: [1, 2],
          startMinute: 1440,
          endMinute: 1000,
        }),
      ),
    ).toBe('23514');
    expect(
      await pgCode(db.insert(schema.companies).values({ name: 'X', screenshotsPer10Min: 4 })),
    ).toBe('23514');
  });
});
