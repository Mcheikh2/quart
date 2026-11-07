import { createDb, runMigrations, type Db } from '@/server/db/client';

export async function createTestDb(): Promise<Db> {
  const db = await createDb('pglite://memory');
  await runMigrations(db);
  return db;
}
