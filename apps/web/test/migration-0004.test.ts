import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDb, createDb, rowsOf, runMigrations, type Db } from '@/server/db/client';
import { applyMigrationsUpTo } from './helpers/migrations';

/*
 * Migration 0004 (journal index 4) adds the seller's two-step sign-in: the `admin` session kind,
 * `sessions.mfa_verified_at`, the users' TOTP columns, `admin_recovery_codes`, and the index the
 * sign-in lock counts with. The enum value is added inside the migrator's transaction, so nothing
 * in the migration may use it. The tests start from a database at index 3 and use raw SQL only.
 */

const opened: Db[] = [];
afterEach(async () => {
  while (opened.length) await closeDb(opened.pop()!);
});

const USER = randomUUID();
const SESSION = randomUUID();

async function before0004(): Promise<Db> {
  const db = await createDb('pglite://memory');
  opened.push(db);
  await applyMigrationsUpTo(db, 3);
  await db.execute(sql`insert into users (id, email, password_hash, name) values (${USER}, 'sami@medinadigital.tn', 'x', 'Sami')`);
  await db.execute(sql`
    insert into sessions (id, user_id, token_hash, kind, expires_at)
    values (${SESSION}, ${USER}, 'hash-1', 'web', '2026-12-01T00:00:00Z')
  `);
  return db;
}

describe('migration 0004: two-step sign-in for sellers', () => {
  // a fresh database migrated twice over: slow under a full parallel run
  it('applies on a database at 0003 the way production runs it, keeping existing rows as they were', { timeout: 30_000 }, async () => {
    const db = await before0004();
    await runMigrations(db);

    const [session] = rowsOf<{ kind: string; mfa_verified_at: unknown }>(
      await db.execute(sql`select kind, mfa_verified_at from sessions where id = ${SESSION}`),
    );
    expect(session).toEqual({ kind: 'web', mfa_verified_at: null });
    const [user] = rowsOf<Record<string, unknown>>(
      await db.execute(sql`select totp_secret_enc, totp_enabled_at, totp_last_step from users where id = ${USER}`),
    );
    expect(user).toEqual({ totp_secret_enc: null, totp_enabled_at: null, totp_last_step: null });

    // once committed, the new kind and the new table are usable
    await db.execute(sql`
      insert into sessions (user_id, token_hash, kind, expires_at, mfa_verified_at)
      values (${USER}, 'hash-2', 'admin', '2026-12-01T00:00:00Z', '2026-11-12T13:32:00Z')
    `);
    await db.execute(sql`insert into admin_recovery_codes (user_id, code_hash) values (${USER}, 'h1')`);
    // a code hash is unique, and the codes go with their seller
    await expect(db.execute(sql`insert into admin_recovery_codes (user_id, code_hash) values (${USER}, 'h1')`)).rejects.toThrow();
    const kinds = rowsOf<{ v: string }>(await db.execute(sql`select unnest(enum_range(null::session_kind))::text as v`)).map((r) => r.v);
    expect(kinds).toEqual(['web', 'device', 'admin']);
    const [index] = rowsOf<{ indexdef: string }>(
      await db.execute(sql`select indexdef from pg_indexes where indexname = 'audit_log_admin_signin_failed_idx'`),
    );
    expect(index!.indexdef).toMatch(/\(\(meta ->> 'email'::text\)\), created_at\).*WHERE \(action = 'admin\.signin_failed'::text\)/);
  });
});
