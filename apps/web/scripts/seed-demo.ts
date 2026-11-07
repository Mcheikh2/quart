/**
 * Seeds the demo company with the mockup day, for today:
 *
 *   pnpm --filter @quart/web seed:demo              (Africa/Tunis)
 *   pnpm --filter @quart/web seed:demo --tz America/Montreal
 *
 * - Opens DATABASE_URL (from .env.local; default pglite://./.data/dev) and runs migrations.
 * - Stop `pnpm dev` first: a PGlite data directory takes one process at a time.
 * - Re-runnable: it deletes the previous "Medina Digital (démo)" company and only its rows, then
 *   seeds it again "relative to now" (anything planned after now is left out, open entries run).
 * - The company schedule covers all seven days so the demo also works on a weekend.
 * - `--tz` picks the company's time zone, e.g. one where it is mid-afternoon right now.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, eq, inArray, or } from 'drizzle-orm';
import { DateTime, IANAZone } from 'luxon';
import { hashPassword } from '../src/server/auth/password';
import { closeDb, createDb, runMigrations, type Db } from '../src/server/db/client';
import {
  activityBlocks,
  appUsage,
  auditLog,
  companies,
  invites,
  memberships,
  presence,
  projects,
  schedules,
  screenshots,
  sessions,
  tasks,
  teamManagers,
  teamMembers,
  teams,
  timeEntries,
  users,
} from '../src/server/db/schema';
import { seedMockupDay } from '../test/fixtures/mockup-day';

const DEMO_COMPANY = 'Medina Digital (démo)';
const PASSWORD = 'demo-password-1';
const OWNER_EMAIL = 'owner@demo.quart';
const EMPLOYEE_EMAIL = 'sara@demo.quart';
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

/** Deletes the demo companies and every row that belongs to them, users included. */
async function removeDemo(db: Db): Promise<number> {
  const found = await db
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.name, DEMO_COMPANY));
  const ids = found.map((c) => c.id);
  if (ids.length === 0) return 0;
  await db.transaction(async (tx) => {
    const members = await tx
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(inArray(memberships.companyId, ids));
    const userIds = members.map((m) => m.userId);
    // Children before parents: every company foreign key restricts deletes.
    for (const table of [
      screenshots,
      activityBlocks,
      appUsage,
      presence,
      timeEntries,
      tasks,
      schedules,
      teamManagers,
      teamMembers,
      teams,
      projects,
      invites,
    ]) {
      await tx.delete(table).where(inArray(table.companyId, ids));
    }
    await tx
      .delete(auditLog)
      .where(or(inArray(auditLog.companyId, ids), inArray(auditLog.actorUserId, userIds)));
    await tx.delete(sessions).where(inArray(sessions.userId, userIds));
    await tx.delete(memberships).where(inArray(memberships.companyId, ids));
    await tx.delete(users).where(inArray(users.id, userIds));
    await tx.delete(companies).where(inArray(companies.id, ids));
  });
  return ids.length;
}

async function main(): Promise<void> {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed demo data in production.');
  const envFile = join(root, '.env.local');
  if (existsSync(envFile)) process.loadEnvFile(envFile);
  const url = process.env.DATABASE_URL ?? 'pglite://./.data/dev';
  const timezone = zoneArg();

  const db = await createDb(url);
  try {
    await runMigrations(db);
    const removed = await removeDemo(db);

    const taken = await db
      .select({ email: users.email })
      .from(users)
      .where(inArray(users.email, [OWNER_EMAIL, EMPLOYEE_EMAIL]));
    if (taken.length) {
      throw new Error(
        `${taken.map((u) => u.email).join(', ')} already belongs to another company. ` +
          'Delete the local database (rm -rf apps/web/.data) and run the seed again.',
      );
    }

    const now = new Date();
    const day = DateTime.fromJSDate(now, { zone: timezone }).toISODate()!;
    const ids = await seedMockupDay(db, {
      day,
      timezone,
      now,
      extra: [
        {
          // The longest name and team the layout has to hold on one line.
          name: 'Marie-Clémentine Ben Abdallah-Lefèvre',
          team: 'Développement commercial',
          activity: 0.71,
          entries: [{ start: '08:40', end: '12:15', idle: [['11:20', '11:40']] }, { start: '13:05' }],
        },
      ],
    });

    const passwordHash = await hashPassword(PASSWORD);
    await db.update(companies).set({ name: DEMO_COMPANY }).where(eq(companies.id, ids.companyId));
    await db
      .update(users)
      .set({ email: OWNER_EMAIL, passwordHash })
      .where(eq(users.id, ids.owner.userId));
    await db
      .update(users)
      .set({ email: EMPLOYEE_EMAIL, passwordHash })
      .where(eq(users.id, ids.people.sara.userId));
    await db
      .update(schedules)
      .set({ weekdays: [1, 2, 3, 4, 5, 6, 7] })
      .where(and(eq(schedules.companyId, ids.companyId), eq(schedules.scope, 'company')));

    const local = DateTime.fromJSDate(now, { zone: timezone });
    const clock = local.toFormat('HH:mm');
    const lines = [
      `${removed ? 'Re-seeded' : 'Seeded'} "${DEMO_COMPANY}" for ${day}, ${clock} in ${timezone}.`,
      '',
      '  Open      http://localhost:3000/login',
      `  Owner     ${OWNER_EMAIL} / ${PASSWORD}`,
      `  Employee  ${EMPLOYEE_EMAIL} / ${PASSWORD}`,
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
