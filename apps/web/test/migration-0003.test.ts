import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, createDb, rowsOf, runMigrations, type Db } from '@/server/db/client';
import { applyMigrationsUpTo } from './helpers/migrations';

/*
 * Migration 0003 (journal index 3) adds companies.frozen_since: when the company last stopped
 * being active. The frozen rule reads it (offline work counts only up to the first freeze), while
 * status_changed_at keeps recording every change. The tests start from a database at index 2 and
 * select raw columns only, so later migrations can't change what they check.
 */

const opened: Db[] = [];
afterEach(async () => {
  while (opened.length) await closeDb(opened.pop()!);
});

const ID = {
  readOnly: randomUUID(),
  suspended: randomUUID(),
  frozenBeforePlan3: randomUUID(),
  reactivated: randomUUID(),
  neverChanged: randomUUID(),
};

/** A database at migration 0002, with companies as Plan 3 Task 9's first version left them. */
async function before0003(): Promise<Db> {
  const db = await createDb('pglite://memory');
  opened.push(db);
  await applyMigrationsUpTo(db, 2);
  await db.execute(sql`
    insert into companies (id, name, status, status_changed_at, plan) values
      (${ID.readOnly}, 'Read-only', 'read_only', '2026-11-01T09:00:00Z', 'paid'),
      (${ID.suspended}, 'Suspended', 'suspended', '2026-11-02T10:30:00Z', 'paid'),
      (${ID.frozenBeforePlan3}, 'Frozen by hand, no instant', 'suspended', null, 'paid'),
      (${ID.reactivated}, 'Reactivated', 'active', '2026-11-03T08:00:00Z', 'paid'),
      (${ID.neverChanged}, 'Never changed', 'active', null, 'paid')
  `);
  return db;
}

async function frozenSince(db: Db): Promise<Record<string, string | null>> {
  const rows = rowsOf<{ id: string; frozen_since: string | Date | null }>(
    await db.execute(sql`select id, frozen_since from companies`),
  );
  const byId = new Map(rows.map((r) => [r.id, r.frozen_since === null ? null : new Date(r.frozen_since).toISOString()]));
  return Object.fromEntries(Object.entries(ID).map(([name, id]) => [name, byId.get(id) ?? null]));
}

const BACKFILLED = {
  readOnly: '2026-11-01T09:00:00.000Z',
  suspended: '2026-11-02T10:30:00.000Z',
  // frozen before any instant was recorded: still nothing passes but stops
  frozenBeforePlan3: null,
  // active companies are not frozen, whatever their last change
  reactivated: null,
  neverChanged: null,
};

describe('migration 0003: frozen_since', () => {
  it('backfills frozen_since from status_changed_at for read-only and suspended companies', async () => {
    const db = await before0003();
    await applyMigrationsUpTo(db, 3);
    expect(await frozenSince(db)).toEqual(BACKFILLED);
    // status_changed_at is left as it was
    const [row] = rowsOf<{ status_changed_at: string | Date }>(
      await db.execute(sql`select status_changed_at from companies where id = ${ID.reactivated}`),
    );
    expect(new Date(row!.status_changed_at).toISOString()).toBe('2026-11-03T08:00:00.000Z');
  });

  // a fresh database migrated twice over: slow under a full parallel run (as migration-0004's)
  it('runMigrations finishes a database left at 0002 the same way, as it does in production', { timeout: 30_000 }, async () => {
    const db = await before0003();
    await runMigrations(db);
    expect(await frozenSince(db)).toEqual(BACKFILLED);
  });
});
