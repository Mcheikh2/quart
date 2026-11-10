import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { rowsOf, type Db } from '@/server/db/client';
import { packageRoot } from '@/server/package-root';

/**
 * Brings a fresh database (`createDb('pglite://memory')`, without `runMigrations`) to the end of
 * migration `lastIndex` of `drizzle/meta/_journal.json`, so a test can insert rows the way an
 * older schema allowed and then watch the next migration act on them.
 *
 * It does what drizzle's migrator does, one migration at a time: the SQL files in journal order,
 * split on `--> statement-breakpoint`, each file in its own transaction, and a row in
 * `drizzle.__drizzle_migrations`. Called again on the same database it carries on after the last
 * migration it applied, and `runMigrations` finishes the rest exactly as it would in production.
 */
export async function applyMigrationsUpTo(db: Db, lastIndex: number): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder: join(packageRoot(), 'drizzle') });
  if (!Number.isInteger(lastIndex) || lastIndex < 0 || lastIndex >= migrations.length) {
    throw new Error(`applyMigrationsUpTo: no migration ${lastIndex} (the journal has ${migrations.length})`);
  }
  // the same bookkeeping table as drizzle-orm's pg migrator
  await db.execute(sql`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
  await db.execute(
    sql`CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`,
  );
  const done = rowsOf<{ created_at: string | number }>(
    await db.execute(sql`select created_at from "drizzle"."__drizzle_migrations" order by created_at`),
  ).map((r) => Number(r.created_at));
  done.forEach((when, i) => {
    if (migrations[i]?.folderMillis !== when) throw new Error('applyMigrationsUpTo: the database is not on this journal');
  });
  if (done.length > lastIndex + 1) {
    throw new Error(`applyMigrationsUpTo: already past migration ${lastIndex} (${done.length} applied)`);
  }
  for (const migration of migrations.slice(done.length, lastIndex + 1)) {
    await db.transaction(async (tx) => {
      for (const statement of migration.sql) {
        if (statement.trim()) await tx.execute(sql.raw(statement));
      }
      await tx.execute(
        sql`insert into "drizzle"."__drizzle_migrations" ("hash", "created_at") values (${migration.hash}, ${migration.folderMillis})`,
      );
    });
  }
}
