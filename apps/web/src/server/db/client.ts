import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import * as schema from './schema';

/**
 * Driver-agnostic Drizzle database. Both the PGlite and postgres-js drivers
 * extend `PgDatabase`, so service code typed against `Db` works with either.
 * Note: the raw result shape of `db.execute()` differs per driver (PGlite
 * returns `{ rows }`, postgres-js returns an array); prefer the query builder.
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

/** Walks up from this file to the `@quart/web` package root. */
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      const name = (JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string }).name;
      if (name === '@quart/web') return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error('Could not locate the @quart/web package root');
    dir = parent;
  }
}

/** Which driver a connection string selects, kept so migrations can match it. */
const drivers = new WeakMap<object, { driver: 'pglite' | 'postgres'; close: () => Promise<void> }>();

export async function createDb(url: string): Promise<Db> {
  if (url.startsWith('pglite://')) {
    const { PGlite } = await import('@electric-sql/pglite');
    const { drizzle } = await import('drizzle-orm/pglite');
    const target = url.slice('pglite://'.length);
    let client: InstanceType<typeof PGlite>;
    if (target === 'memory') {
      client = new PGlite();
    } else {
      const dir = isAbsolute(target) ? target : resolve(packageRoot(), target);
      mkdirSync(dirname(dir), { recursive: true });
      client = new PGlite(dir);
    }
    const db = drizzle(client, { schema });
    drivers.set(db, { driver: 'pglite', close: () => client.close() });
    return db;
  }
  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) {
    const { default: postgres } = await import('postgres');
    const { drizzle } = await import('drizzle-orm/postgres-js');
    const sql = postgres(url);
    const db = drizzle(sql, { schema });
    drivers.set(db, { driver: 'postgres', close: () => sql.end() });
    return db;
  }
  throw new Error(`Unsupported DATABASE_URL scheme: ${url.split(':')[0]}`);
}

/** Applies `apps/web/drizzle`. A no-op until the first migration is generated. */
export async function runMigrations(db: Db): Promise<void> {
  const migrationsFolder = join(packageRoot(), 'drizzle');
  if (!existsSync(join(migrationsFolder, 'meta', '_journal.json'))) return;
  const driver = drivers.get(db)?.driver;
  if (driver === 'pglite') {
    const { migrate } = await import('drizzle-orm/pglite/migrator');
    await migrate(db as Parameters<typeof migrate>[0], { migrationsFolder });
  } else if (driver === 'postgres') {
    const { migrate } = await import('drizzle-orm/postgres-js/migrator');
    await migrate(db as Parameters<typeof migrate>[0], { migrationsFolder });
  } else {
    throw new Error('runMigrations: database was not created by createDb');
  }
}

declare global {
  var __quartDb: Promise<Db> | undefined;
}

/** Singleton cached on globalThis so Next dev HMR does not open a second connection. */
export async function getDb(): Promise<Db> {
  if (!globalThis.__quartDb) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    const pending = createDb(url);
    globalThis.__quartDb = pending;
    pending.catch(() => {
      if (globalThis.__quartDb === pending) globalThis.__quartDb = undefined;
    });
  }
  return globalThis.__quartDb;
}

export function setDbForTests(db: Db): void {
  globalThis.__quartDb = Promise.resolve(db);
}

/** Forgets the cached singleton (tests only). */
export function resetDbForTests(): void {
  globalThis.__quartDb = undefined;
}

/** Closes the underlying connection of a database made by createDb. */
export async function closeDb(db: Db): Promise<void> {
  await drivers.get(db)?.close();
}

/** Normalizes the result of `db.execute()` to a row array for either driver. */
export function rowsOf<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows: T[] }).rows;
}
