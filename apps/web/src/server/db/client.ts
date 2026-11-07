import { existsSync, readFileSync } from 'node:fs';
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
const drivers = new WeakMap<object, 'pglite' | 'postgres'>();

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
      client = new PGlite(dir);
    }
    const db = drizzle(client, { schema });
    drivers.set(db, 'pglite');
    return db;
  }
  if (url.startsWith('postgres://') || url.startsWith('postgresql://')) {
    const { default: postgres } = await import('postgres');
    const { drizzle } = await import('drizzle-orm/postgres-js');
    const db = drizzle(postgres(url), { schema });
    drivers.set(db, 'postgres');
    return db;
  }
  throw new Error(`Unsupported DATABASE_URL scheme: ${url.split(':')[0]}`);
}

/** Applies `apps/web/drizzle`. A no-op until the first migration is generated. */
export async function runMigrations(db: Db): Promise<void> {
  const migrationsFolder = join(packageRoot(), 'drizzle');
  if (!existsSync(join(migrationsFolder, 'meta', '_journal.json'))) return;
  const driver = drivers.get(db);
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

let singleton: Promise<Db> | undefined;

export function getDb(): Promise<Db> {
  if (!singleton) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    singleton = createDb(url);
  }
  return singleton;
}

export function setDbForTests(db: Db): void {
  singleton = Promise.resolve(db);
}

/** Normalizes the result of `db.execute()` to a row array for either driver. */
export function rowsOf<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows: T[] }).rows;
}
