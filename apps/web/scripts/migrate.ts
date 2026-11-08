/**
 * Applies the migrations to DATABASE_URL (from .env.local) and exits. The app does not migrate on
 * startup, so run this once on a fresh database before `next start`:
 *
 *   DATABASE_URL=pglite://<dir> pnpm --filter @quart/web db:migrate
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, createDb, runMigrations } from '../src/server/db/client';

const envFile = join(fileURLToPath(new URL('..', import.meta.url)), '.env.local');
if (existsSync(envFile)) process.loadEnvFile(envFile);
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is not set');
const db = await createDb(url);
await runMigrations(db);
await closeDb(db);
console.log('Migrations applied.');
