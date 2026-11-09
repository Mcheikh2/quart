/**
 * Seeds the demo company with the mockup day, for today:
 *
 *   pnpm --filter @quart/web seed:demo                       (Africa/Tunis)
 *   pnpm --filter @quart/web seed:demo --tz America/Anchorage
 *
 * - Opens DATABASE_URL (from .env.local; default pglite://./.data/dev) and runs migrations.
 *   Any database other than a local PGlite one needs --force-remote.
 * - Stop `pnpm dev` first: a PGlite data directory takes one process at a time.
 * - Re-runnable: it replaces the company whose owner is owner@demo.quart, and deletes only users
 *   with the demo's own @demo.quart addresses (see scripts/demo.ts for the safety rules).
 * - `--tz` picks the company's time zone, e.g. one where it is mid-afternoon right now.
 * - With local storage (STORAGE_DRIVER=local, the default) each demo screenshot gets a placeholder
 *   image under STORAGE_LOCAL_DIR, and the replaced demo's images are deleted.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DateTime, IANAZone } from 'luxon';
import { hashPassword } from '../src/server/auth/password';
import { closeDb, createDb, runMigrations } from '../src/server/db/client';
import {
  DEMO_COMPANY_NAME,
  DEMO_EMPLOYEE_EMAIL,
  DEMO_OWNER_EMAIL,
  DEMO_PASSWORD,
  assertSeedTarget,
  seedDemo,
} from './demo';
import { storeDemoImages } from './demo-images';

const DEFAULT_ZONE = 'Africa/Tunis';
const root = fileURLToPath(new URL('..', import.meta.url));

function zoneArg(): string {
  const i = process.argv.indexOf('--tz');
  const zone = i === -1 ? DEFAULT_ZONE : process.argv[i + 1];
  if (!zone || !IANAZone.isValidZone(zone)) {
    throw new Error(`--tz needs an IANA time zone, e.g. Europe/Paris (got ${zone ?? 'nothing'})`);
  }
  return zone;
}

async function main(): Promise<void> {
  const envFile = join(root, '.env.local');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const url = process.env.DATABASE_URL ?? 'pglite://./.data/dev';
  assertSeedTarget(url, {
    forceRemote: process.argv.includes('--force-remote'),
    nodeEnv: process.env.NODE_ENV,
  });
  const timezone = zoneArg();

  const db = await createDb(url);
  try {
    await runMigrations(db);
    const now = new Date();
    const { day, replaced, objects } = await seedDemo(db, {
      now,
      timezone,
      passwordHash: await hashPassword(DEMO_PASSWORD),
    });
    const images = await storeDemoImages(objects);

    const local = DateTime.fromJSDate(now, { zone: timezone });
    const clock = local.toFormat('HH:mm');
    const lines = [
      `${replaced ? 'Re-seeded' : 'Seeded'} "${DEMO_COMPANY_NAME}" for ${day}, ${clock} in ${timezone}.`,
      '',
      '  Open      http://localhost:3000/login',
      `  Owner     ${DEMO_OWNER_EMAIL} / ${DEMO_PASSWORD}`,
      `  Employee  ${DEMO_EMPLOYEE_EMAIL} / ${DEMO_PASSWORD}`,
      '',
      images.stored
        ? `${images.written} demo screenshots, each with a placeholder image in local storage.`
        : 'STORAGE_DRIVER is not local: the demo screenshots have no images.',
      '',
    ];
    if (local.hour < 10 || local.hour >= 19) {
      lines.push(
        `It is ${clock} in ${timezone}, so the drawn day (08:00 to 14:32) is mostly ahead or long`,
        'over. For the day as drawn, re-run with --tz and a zone where it is mid-afternoon now.',
        '',
      );
    }
    console.log(lines.join('\n'));
  } finally {
    await closeDb(db);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
