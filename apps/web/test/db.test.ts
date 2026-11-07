import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  closeDb,
  createDb,
  getDb,
  resetDbForTests,
  rowsOf,
  setDbForTests,
} from '@/server/db/client';
import { createTestDb } from './helpers/db';

describe('database plumbing', () => {
  afterEach(() => resetDbForTests());

  it('opens an in-memory migrated database and runs a query', async () => {
    const db = await createTestDb();
    const r = await db.execute(sql`select 1 as one`);
    expect(Number(rowsOf(r)[0]?.one)).toBe(1);
  });

  // Two cold PGlite starts on disk: allow for a busy machine running the other test files.
  it('persists data in a pglite directory (path with a space) across reopen', { timeout: 30_000 }, async () => {
    const base = await mkdtemp(join(tmpdir(), 'quart db '));
    const url = `pglite://${join(base, 'data dir')}`;
    try {
      const first = await createDb(url);
      await first.execute(sql`create table t (n int)`);
      await first.execute(sql`insert into t values (42)`);
      await closeDb(first);

      const second = await createDb(url);
      const r = await second.execute(sql`select n from t`);
      expect(Number(rowsOf(r)[0]?.n)).toBe(42);
      await closeDb(second);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('getDb returns the instance given to setDbForTests', async () => {
    const db = await createTestDb();
    setDbForTests(db);
    expect(await getDb()).toBe(db);
  });

  it('getDb rejects when DATABASE_URL is unset', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      resetDbForTests();
      await expect(getDb()).rejects.toThrow('DATABASE_URL');
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
  });
});
