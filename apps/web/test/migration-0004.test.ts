import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, createDb, rowsOf, runMigrations, type Db } from '@/server/db/client';
import { applyMigrationsUpTo } from './helpers/migrations';

/*
 * Migration 0004 (journal index 4) moves accounts to Clerk: `users.clerk_user_id` (unique, null
 * until linked) is added, `users.password_hash` is dropped, and the only session kind left is
 * `device` (the web sessions are Clerk's now, so they are deleted first). Task 10's unreleased
 * 0004 (the seller's own two-step sign-in) is gone: only throwaway databases ever ran it. The
 * test starts from a database at index 3 and uses raw SQL only.
 */

const opened: Db[] = [];
afterEach(async () => {
  while (opened.length) await closeDb(opened.pop()!);
});

const USER = randomUUID();
const WEB = randomUUID();
const DEVICE = randomUUID();

async function before0004(): Promise<Db> {
  const db = await createDb('pglite://memory');
  opened.push(db);
  await applyMigrationsUpTo(db, 3);
  await db.execute(sql`insert into users (id, email, password_hash, name) values (${USER}, 'sami@medinadigital.tn', '$argon2id$x', 'Sami')`);
  await db.execute(sql`
    insert into sessions (id, user_id, token_hash, kind, expires_at) values
      (${WEB}, ${USER}, 'hash-web', 'web', '2026-12-01T00:00:00Z'),
      (${DEVICE}, ${USER}, 'hash-device', 'device', '2027-05-01T00:00:00Z')
  `);
  return db;
}

const columns = async (db: Db) =>
  rowsOf<{ column_name: string }>(
    await db.execute(sql`select column_name from information_schema.columns where table_name = 'users' order by column_name`),
  ).map((r) => r.column_name);

describe('migration 0004: accounts on Clerk', () => {
  // a fresh database migrated twice over: slow under a full parallel run
  it('migration 0004 adds clerk_user_id and drops password_hash', { timeout: 30_000 }, async () => {
    const db = await before0004();
    expect(await columns(db)).toContain('password_hash');
    await runMigrations(db);

    const cols = await columns(db);
    expect(cols).toContain('clerk_user_id');
    expect(cols).not.toContain('password_hash');
    expect(cols).not.toContain('totp_secret_enc');
    // the user is kept as it was, unlinked until their first verified sign-in
    const [user] = rowsOf<Record<string, unknown>>(
      await db.execute(sql`select email, name, clerk_user_id from users where id = ${USER}`),
    );
    expect(user).toEqual({ email: 'sami@medinadigital.tn', name: 'Sami', clerk_user_id: null });

    // the device key stays (the desktop keeps syncing); the web session is gone
    const kept = rowsOf<{ id: string; kind: string }>(await db.execute(sql`select id, kind::text as kind from sessions`));
    expect(kept).toEqual([{ id: DEVICE, kind: 'device' }]);
    const kinds = rowsOf<{ v: string }>(await db.execute(sql`select unnest(enum_range(null::session_kind))::text as v`)).map((r) => r.v);
    expect(kinds).toEqual(['device']);
    await expect(
      db.execute(sql`insert into sessions (user_id, token_hash, kind, expires_at) values (${USER}, 'h2', 'web', '2026-12-01T00:00:00Z')`),
    ).rejects.toThrow();

    // a Clerk user links to one Quart user at most; any number may be unlinked
    await db.execute(sql`update users set clerk_user_id = 'user_2abc' where id = ${USER}`);
    await db.execute(sql`insert into users (email, name) values ('a@example.com', 'A'), ('b@example.com', 'B')`);
    await expect(
      db.execute(sql`insert into users (email, name, clerk_user_id) values ('c@example.com', 'C', 'user_2abc')`),
    ).rejects.toThrow();
    // no table or index of the old seller two-step sign-in
    const leftovers = rowsOf<{ n: number }>(
      await db.execute(sql`
        select count(*)::int as n from pg_class
        where relname in ('admin_recovery_codes', 'audit_log_admin_signin_failed_idx')
      `),
    );
    expect(leftovers).toEqual([{ n: 0 }]);
  });
});
