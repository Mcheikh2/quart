import { join } from 'node:path';
import type { Db } from '@/server/db/client';
import * as schema from '@/server/db/schema';
import { packageRoot } from '@/server/package-root';

/**
 * A migrated PGlite database that writes down every statement in order, with the transaction
 * edges as `BEGIN`, `COMMIT` and `ROLLBACK`. PGlite is one connection, so it can't show two
 * transactions racing; this shows the code path instead: which lock comes first, and what runs
 * inside the transaction. With `params`, each statement is followed by its parameters as
 * ` -- ["…"]`, so a test can tell which row or which member a statement is about.
 */
export async function recordingDb(
  opts: { params?: boolean } = {},
): Promise<{ db: Db; log: string[]; close: () => Promise<void> }> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const { migrate } = await import('drizzle-orm/pglite/migrator');
  const client = new PGlite();
  const log: string[] = [];
  const db = drizzle(client, {
    schema,
    logger: {
      logQuery: (query, params) =>
        void log.push(opts.params && params.length > 0 ? `${query} -- ${JSON.stringify(params)}` : query),
    },
  });
  await migrate(db, { migrationsFolder: join(packageRoot(), 'drizzle') });
  const transaction = client.transaction.bind(client);
  client.transaction = (async (fn: Parameters<typeof transaction>[0]) => {
    log.push('BEGIN');
    try {
      const out = await transaction(fn);
      log.push('COMMIT');
      return out;
    } catch (err) {
      log.push('ROLLBACK');
      throw err;
    }
  }) as typeof client.transaction;
  log.length = 0;
  return { db, log, close: () => client.close() };
}
