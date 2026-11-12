import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, createDb, rowsOf, runMigrations, type Db } from '@/server/db/client';
import { applyMigrationsUpTo } from './helpers/migrations';

/*
 * Migration 0002 (journal index 2) moves the trial from companies.status to companies.plan.
 * The tests start from a database at index 1, holding rows as Plans 1 and 2 wrote them, and
 * select raw columns only, so later migrations can't change what they check.
 */

const opened: Db[] = [];
afterEach(async () => {
  while (opened.length) await closeDb(opened.pop()!);
});

/** The Postgres error a write raised (its code and, for a CHECK, the constraint), or undefined. */
async function pgError(p: Promise<unknown>): Promise<{ code?: string; constraint?: string } | undefined> {
  try {
    await p;
  } catch (e) {
    const err = ((e as { cause?: unknown }).cause ?? e) as { code?: string; constraint?: string };
    return { code: err.code, constraint: err.constraint };
  }
  return undefined;
}

const LEGACY = {
  trial: randomUUID(),
  active: randomUUID(),
  readOnly: randomUUID(),
  suspended: randomUUID(),
};

/** A database at migration 0001 with one company per old status, as the old schema stored them. */
async function legacyDb(): Promise<Db> {
  const db = await createDb('pglite://memory');
  opened.push(db);
  // a server session in a DST zone: the backfill must still add exactly 14 × 24 h
  await db.execute(sql`set time zone 'Europe/Paris'`);
  await applyMigrationsUpTo(db, 1);
  await db.execute(sql`
    insert into companies (id, name, status, trial_ends_at, created_at) values
      (${LEGACY.trial}, 'Legacy trial', 'trial', null, '2026-10-01T00:00:00Z'),
      (${LEGACY.active}, 'Legacy active', 'active', null, '2026-09-01T08:00:00Z'),
      (${LEGACY.readOnly}, 'Legacy read-only', 'read_only', '2026-10-20T09:30:00Z', '2026-10-06T09:30:00Z'),
      (${LEGACY.suspended}, 'Legacy suspended', 'suspended', null, '2026-10-20T08:00:00Z')
  `);
  return db;
}

interface CompanyRow {
  status: string;
  plan: string;
  seats: number | null;
  billingPeriod: string | null;
  statusChangedAt: string | null;
  trialEndsAt: string | null;
}

const iso = (v: unknown) => (v === null ? null : new Date(v as string | Date).toISOString());

async function company(db: Db, id: string): Promise<CompanyRow> {
  const [row] = rowsOf<Record<string, unknown>>(
    await db.execute(sql`
      select status::text as status, plan::text as plan, seats, billing_period::text as billing_period,
             status_changed_at, trial_ends_at
      from companies where id = ${id}
    `),
  );
  if (!row) throw new Error(`no company ${id}`);
  return {
    status: row.status as string,
    plan: row.plan as string,
    seats: row.seats as number | null,
    billingPeriod: row.billing_period as string | null,
    statusChangedAt: iso(row.status_changed_at),
    trialEndsAt: iso(row.trial_ends_at),
  };
}

const enumValues = async (db: Db, type: string) =>
  rowsOf<{ v: string }>(
    await db.execute(sql`select unnest(enum_range(null::${sql.raw(type)}))::text as v`),
  ).map((r) => r.v);

async function expectMovedToPlan(db: Db) {
  // the trial moves to the plan, and its end is backfilled as created + 14 days
  expect(await company(db, LEGACY.trial)).toEqual({
    status: 'active',
    plan: 'trial',
    seats: null,
    billingPeriod: null,
    statusChangedAt: null,
    trialEndsAt: '2026-10-15T00:00:00.000Z',
  });
  // old 'active' meant "no longer on trial" (only a hand edit set it): the paid plan, and no
  // made-up trial date
  expect(await company(db, LEGACY.active)).toEqual({
    status: 'active',
    plan: 'paid',
    seats: null,
    billingPeriod: null,
    statusChangedAt: null,
    trialEndsAt: null,
  });
  // read-only and suspended stay, on the trial plan (the column default); a trial end already set is kept
  expect(await company(db, LEGACY.readOnly)).toMatchObject({
    status: 'read_only',
    plan: 'trial',
    seats: null,
    trialEndsAt: '2026-10-20T09:30:00.000Z',
  });
  // created before the clocks went back on 25 October, and still exactly 14 × 24 h later
  expect(await company(db, LEGACY.suspended)).toMatchObject({
    status: 'suspended',
    plan: 'trial',
    trialEndsAt: '2026-11-03T08:00:00.000Z',
  });
}

describe('migration 0002: plan, seats and billing period', () => {
  it('migration 0002 moves trial status to plan and backfills trial_ends_at', async () => {
    const db = await legacyDb();
    await applyMigrationsUpTo(db, 2);
    await expectMovedToPlan(db);
  });

  it('after it, the status has no trial, and a new company is active on the trial plan, with an end', async () => {
    const db = await legacyDb();
    await applyMigrationsUpTo(db, 2);
    expect(await enumValues(db, 'company_status')).toEqual(['active', 'read_only', 'suspended']);
    expect(await enumValues(db, 'company_plan')).toEqual(['trial', 'paid', 'free']);
    expect(await enumValues(db, 'billing_period')).toEqual(['monthly', 'yearly']);

    const [fresh] = rowsOf<{ status: string; plan: string; seats: number | null }>(
      await db.execute(sql`
        insert into companies (name, trial_ends_at) values ('New', '2026-11-24T10:00:00Z')
        returning status::text, plan::text, seats
      `),
    );
    expect(fresh).toEqual({ status: 'active', plan: 'trial', seats: null });
    // the defaults alone are a trial with no end, which the new CHECK refuses
    expect(await pgError(db.execute(sql`insert into companies (name) values ('No end')`))).toEqual({
      code: '23514',
      constraint: 'companies_trial_has_end',
    });
    // 22P02: invalid input value for enum
    expect(
      (await pgError(db.execute(sql`insert into companies (name, status, trial_ends_at) values ('Old', 'trial', now())`)))
        ?.code,
    ).toBe('22P02');
  });

  // a fresh database migrated twice over: slow under a full parallel run (as migration-0004's)
  it('runMigrations finishes a database left at 0001 the same way, as it does in production', { timeout: 30_000 }, async () => {
    const db = await legacyDb();
    await runMigrations(db);
    await expectMovedToPlan(db);
  });
});
