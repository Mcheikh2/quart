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
 * - Clerk: with CLERK_SECRET_KEY set (and no QUART_FAKE_CLERK=1), each demo person is found or
 *   created in that Clerk application, with the demo password and the address verified, and
 *   linked. Otherwise they get fake ids, the accounts fake mode knows (same password). It never
 *   deletes anything in Clerk.
 * - A production instance's key (sk_live_…) is refused, before anything is written, unless
 *   --allow-live-clerk is given: the demo password is published, so the demo people belong in a
 *   development instance.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DateTime, IANAZone } from 'luxon';
import { getClerk } from '../src/server/auth/clerk';
import { closeDb, createDb, runMigrations } from '../src/server/db/client';
import {
  DEMO_COMPANY_NAME,
  DEMO_EMPLOYEE_EMAIL,
  DEMO_OWNER_EMAIL,
  DEMO_PASSWORD,
  ALLOW_LIVE_CLERK_FLAG,
  assertSeedTarget,
  demoClerkSeam,
  seedDemo,
  type DemoClerkResult,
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

/** A Clerk Backend API refusal in its own words (a weak or breached password, say), or the error. */
function describe(err: unknown): string {
  const first = (err as { errors?: Array<{ longMessage?: string; message?: string }> } | null)?.errors?.[0];
  return first?.longMessage ?? first?.message ?? (err instanceof Error ? err.message : String(err));
}

function clerkLines(result: DemoClerkResult): string[] {
  const lines =
    result.mode === 'fake'
      ? [
          `  Clerk     fake ids (no CLERK_SECRET_KEY, or QUART_FAKE_CLERK=1): sign in with fake mode,`,
          `            QUART_FAKE_CLERK=1 pnpm --filter @quart/web dev -H 127.0.0.1, password ${DEMO_PASSWORD}`,
        ]
      : [
          `  Clerk     ${result.created} account(s) created, ${result.found} found in the application of`,
          `            CLERK_SECRET_KEY; new ones have the password ${DEMO_PASSWORD}`,
        ];
  for (const skipped of result.skipped) lines.push(`  Unlinked  ${skipped}`);
  return lines;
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
  // the real Clerk only with its keys, never in fake mode, and a production instance only with
  // --allow-live-clerk (getClerk() says what is missing). Before the database is opened.
  const clerk = demoClerkSeam(process.env, { allowLiveClerk: process.argv.includes(ALLOW_LIVE_CLERK_FLAG), getClerk });

  const db = await createDb(url);
  try {
    await runMigrations(db);
    const now = new Date();
    const seeded = await seedDemo(db, { now, timezone, clerk });
    const { day, replaced, objects } = seeded;
    const images = await storeDemoImages(objects);

    const local = DateTime.fromJSDate(now, { zone: timezone });
    const clock = local.toFormat('HH:mm');
    const lines = [
      `${replaced ? 'Re-seeded' : 'Seeded'} "${DEMO_COMPANY_NAME}" for ${day}, ${clock} in ${timezone}.`,
      '',
      '  Open      http://localhost:3000/login',
      `  Owner     ${DEMO_OWNER_EMAIL}`,
      `  Employee  ${DEMO_EMPLOYEE_EMAIL}`,
      ...clerkLines(seeded.clerk),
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
  // a Clerk refusal comes after the demo's rows were committed: re-running is safe
  console.error(describe(err));
  process.exitCode = 1;
});
