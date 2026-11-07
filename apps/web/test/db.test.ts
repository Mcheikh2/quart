import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { rowsOf } from '@/server/db/client';
import { createTestDb } from './helpers/db';

describe('database plumbing', () => {
  it('opens an in-memory migrated database and runs a query', async () => {
    const db = await createTestDb();
    const r = await db.execute(sql`select 1 as one`);
    expect(Number(rowsOf(r)[0]?.one)).toBe(1);
  });
});
