/**
 * The demo company that `seed:demo` (re)creates, and the guards around it, apart from the CLI so
 * they can be tested.
 *
 * Safety rules:
 * - Only a local PGlite database, unless the caller passes --force-remote. Never in production.
 * - The demo is the company whose owner is owner@demo.quart. Its name is never used to find it.
 * - The only users ever deleted are the demo's own, by their fixed @demo.quart addresses.
 * - Every check runs before anything is deleted, and the reset is one transaction.
 * - Clerk is asked only after that transaction, and only to find or create the demo people.
 */
import { and, eq, inArray, ne, or } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { fakeClerkIdFor } from '../src/server/auth/clerk-fake';
import type { ClerkSeam } from '../src/server/auth/clerk-types';
import type { Db } from '../src/server/db/client';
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
import {
  seedMockupDay,
  type ExtraPerson,
  type MockupIds,
  type MockupPerson,
} from '../test/fixtures/mockup-day';

export const DEMO_COMPANY_NAME = 'Medina Digital (démo)';
/** The demo people's password on Clerk (Plan 3C Task 5 creates them there when keys are set). */
export const DEMO_PASSWORD = 'demo-password-1';

const DOMAIN = 'demo.quart';
const PEOPLE_EMAILS: Record<MockupPerson | 'owner', string> = {
  owner: `owner@${DOMAIN}`,
  sara: `sara@${DOMAIN}`,
  hedi: `hedi@${DOMAIN}`,
  youssef: `youssef@${DOMAIN}`,
  amine: `amine@${DOMAIN}`,
  camille: `camille@${DOMAIN}`,
  karim: `karim@${DOMAIN}`,
  nour: `nour@${DOMAIN}`,
  lina: `lina@${DOMAIN}`,
};
export const DEMO_OWNER_EMAIL = PEOPLE_EMAILS.owner;
export const DEMO_EMPLOYEE_EMAIL = PEOPLE_EMAILS.sara;

/** The longest name and team the layout has to hold on one line. */
const LONG_NAME: ExtraPerson & { email: string } = {
  name: 'Marie-Clémentine Ben Abdallah-Lefèvre',
  team: 'Développement commercial',
  email: `marie-clementine@${DOMAIN}`,
  activity: 0.71,
  entries: [{ start: '08:40', end: '12:15', idle: [['11:20', '11:40']] }, { start: '13:05' }],
};

/** Every address the demo uses: the only users the seed ever deletes. */
export const DEMO_EMAILS: readonly string[] = [...Object.values(PEOPLE_EMAILS), LONG_NAME.email];

/** Throws unless the database is a local PGlite one, or the caller forces another. */
export function assertSeedTarget(
  url: string,
  opts: { forceRemote?: boolean; nodeEnv?: string } = {},
): void {
  if (opts.nodeEnv === 'production') throw new Error('Refusing to seed demo data in production.');
  if (url.startsWith('pglite://') || opts.forceRemote) return;
  // the scheme only: the URL may carry a password
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1] ?? 'non-PGlite';
  throw new Error(
    `Refusing to seed a ${scheme} database: the demo seed deletes and rewrites the demo's rows. ` +
      'Pass --force-remote if this database is yours to change.',
  );
}

export interface DemoPlan {
  /** The company whose owner is owner@demo.quart, if there is one. */
  companyId: string | null;
  /** Its users; all have demo addresses when there are no blockers. */
  userIds: string[];
  /** Why the demo cannot be reset safely. Nothing is deleted while there is one. */
  blockers: string[];
}

const RESET_HINT = 'Delete the local database (rm -rf apps/web/.data) and seed again.';

/** Finds the demo company and checks that resetting it touches only demo users. */
export async function planDemoReset(db: Db): Promise<DemoPlan> {
  const demoUsers = await db
    .select({
      email: users.email,
      companyId: memberships.companyId,
      role: memberships.role,
    })
    .from(users)
    .leftJoin(memberships, eq(memberships.userId, users.id))
    .where(inArray(users.email, [...DEMO_EMAILS]));

  const owner = demoUsers.find((u) => u.email === DEMO_OWNER_EMAIL && u.role === 'owner');
  const companyId = owner?.companyId ?? null;
  const blockers: string[] = [];

  for (const u of demoUsers) {
    if (companyId === null || u.companyId !== companyId) {
      blockers.push(`${u.email} is already used outside the demo company.`);
    }
  }

  let userIds: string[] = [];
  if (companyId !== null) {
    const members = await db
      .select({ id: users.id, email: users.email })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .where(eq(memberships.companyId, companyId));
    for (const m of members) {
      if (!DEMO_EMAILS.includes(m.email)) {
        blockers.push(`${m.email} is a member of the demo company but not part of the demo.`);
      }
    }
    userIds = members.filter((m) => DEMO_EMAILS.includes(m.email)).map((m) => m.id);
  }

  return { companyId, userIds, blockers };
}

/**
 * Deletes the demo company, its rows and its demo users, following a plan with no blockers.
 * Returns the storage keys of its screenshots, whose images go once the transaction commits.
 */
async function removeDemo(db: Db, plan: DemoPlan): Promise<string[]> {
  if (plan.blockers.length) throw new Error([...plan.blockers, RESET_HINT].join('\n'));
  if (plan.companyId === null) return [];
  const ids = [plan.companyId];
  const shots = await db
    .select({ key: screenshots.storageKey, thumbKey: screenshots.thumbKey })
    .from(screenshots)
    .where(inArray(screenshots.companyId, ids));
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
    await db.delete(table).where(inArray(table.companyId, ids));
  }
  await db
    .delete(auditLog)
    .where(or(inArray(auditLog.companyId, ids), inArray(auditLog.actorUserId, plan.userIds)));
  await db.delete(sessions).where(inArray(sessions.userId, plan.userIds));
  await db.delete(memberships).where(inArray(memberships.companyId, ids));
  // belt and braces: an id and a demo address, both
  await db
    .delete(users)
    .where(and(inArray(users.id, plan.userIds), inArray(users.email, [...DEMO_EMAILS])));
  await db.delete(companies).where(inArray(companies.id, ids));
  return shots.flatMap((s) => [s.key, s.thumbKey]);
}

/** The screenshot images the seed changes: write one per new screenshot, remove the replaced ones. */
export interface DemoObjects {
  write: Array<{ key: string; thumbKey: string }>;
  remove: string[];
}

/**
 * Where the demo people's Clerk accounts come from (spec §5.2): the real Clerk's Backend API when
 * `CLERK_SECRET_KEY` is set (`live`), else fake ids (`fake`), the ones fake mode knows as those
 * verified addresses with the demo password. Fake mode (`QUART_FAKE_CLERK=1`) always gets fake
 * ids, keys or not: a fake-mode server would not know real ids. Never refuses.
 */
export function demoClerkMode(env: Record<string, string | undefined> = process.env): 'fake' | 'live' {
  if (env.QUART_FAKE_CLERK?.trim() === '1') return 'fake';
  return env.CLERK_SECRET_KEY?.trim() ? 'live' : 'fake';
}

/** The flag that lets `seed:demo` write the demo people into a production Clerk instance. */
export const ALLOW_LIVE_CLERK_FLAG = '--allow-live-clerk';

/**
 * The Clerk seam `seed:demo` links the demo people through, or null for fake ids (`demoClerkMode`).
 * A production instance's key (`sk_live_…`) is refused unless `allowLiveClerk` (the
 * `--allow-live-clerk` flag): the demo people have a published password, so they belong in a
 * development instance (the owner's prerequisite). The command calls this before it opens the
 * database, and the refusal comes before `getClerk` is called, so a refused run writes nothing,
 * here or in Clerk. Fake mode never refuses: nothing reaches Clerk there.
 */
export function demoClerkSeam(
  env: Record<string, string | undefined>,
  opts: { allowLiveClerk: boolean; getClerk: () => ClerkSeam },
): ClerkSeam | null {
  if (demoClerkMode(env) === 'fake') return null;
  if (env.CLERK_SECRET_KEY?.trim().startsWith('sk_live_') && !opts.allowLiveClerk) {
    throw new Error(
      'CLERK_SECRET_KEY is a production instance key (sk_live_…): seed:demo would create the demo ' +
        `people there, with their published password. Use a development instance's key (sk_test_…), ` +
        `or pass ${ALLOW_LIVE_CLERK_FLAG} if you really mean that instance. Nothing was written.`,
    );
  }
  return opts.getClerk();
}

/** How the demo people were linked to Clerk: made there, found there, or left unlinked (and why). */
export interface DemoClerkResult {
  mode: 'fake' | 'live';
  created: number;
  found: number;
  /** "<address>: <why>", for each demo person left unlinked; they still link at a first verified sign-in. */
  skipped: string[];
}

/**
 * Gives each demo person their `clerk_user_id`. With a Clerk seam (keys set): the Clerk user with
 * that address, or a new one with the demo password and the address verified (the Backend API
 * marks it so). Without: `fakeClerkIdFor(address)`. Idempotent: a re-run finds the same accounts.
 * A person is left unlinked, and named in `skipped`, when Clerk's account doesn't have the
 * address as its verified primary one, or when another Quart user already holds that id.
 */
async function linkDemoPeople(db: Db, clerk: ClerkSeam | null): Promise<DemoClerkResult> {
  const result: DemoClerkResult = { mode: clerk ? 'live' : 'fake', created: 0, found: 0, skipped: [] };
  const people = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(inArray(users.email, [...DEMO_EMAILS]))
    .orderBy(users.email);
  for (const person of people) {
    let clerkUserId: string;
    if (!clerk) {
      clerkUserId = fakeClerkIdFor(person.email);
    } else {
      const account = await clerk.findUserByEmail(person.email);
      if (account) {
        if (!account.emailVerified || account.primaryEmail?.trim().toLowerCase() !== person.email) {
          result.skipped.push(`${person.email}: Clerk's account doesn't have it as its verified primary address`);
          continue;
        }
        clerkUserId = account.id;
        result.found++;
      } else {
        clerkUserId = await clerk.createUser({ email: person.email, password: DEMO_PASSWORD, name: person.name });
        result.created++;
      }
    }
    const [holder] = await db
      .select({ email: users.email })
      .from(users)
      .where(and(eq(users.clerkUserId, clerkUserId), ne(users.id, person.id)))
      .limit(1);
    if (holder) {
      result.skipped.push(`${person.email}: its Clerk account already signs in as ${holder.email}`);
      continue;
    }
    await db.update(users).set({ clerkUserId }).where(eq(users.id, person.id));
  }
  return result;
}

/**
 * (Re)creates the demo company with the mockup day for today in `timezone`, as one transaction.
 * The company schedule covers all seven days so the demo
 * has late people on a weekend too. The screenshot images are left to `storeDemoImages`
 * (scripts/demo-images.ts), after the commit. Then the demo people get their Clerk ids: through
 * `clerk` (the Backend API, when the keys are set), or fake ids without it (`demoClerkMode`).
 */
export async function seedDemo(
  db: Db,
  opts: { now: Date; timezone: string; clerk?: ClerkSeam | null },
): Promise<{ day: string; replaced: boolean; ids: MockupIds; objects: DemoObjects; clerk: DemoClerkResult }> {
  const seeded = await seedDemoRows(db, opts);
  return { ...seeded, clerk: await linkDemoPeople(db, opts.clerk ?? null) };
}

async function seedDemoRows(
  db: Db,
  opts: { now: Date; timezone: string },
): Promise<{ day: string; replaced: boolean; ids: MockupIds; objects: DemoObjects }> {
  const day = DateTime.fromJSDate(opts.now, { zone: opts.timezone }).toISODate()!;
  return db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    const plan = await planDemoReset(tx);
    const remove = await removeDemo(tx, plan);

    const ids = await seedMockupDay(tx, {
      day,
      timezone: opts.timezone,
      now: opts.now,
      emails: PEOPLE_EMAILS,
      extra: [LONG_NAME],
    });
    await tx.update(companies).set({ name: DEMO_COMPANY_NAME }).where(eq(companies.id, ids.companyId));
    await tx
      .update(schedules)
      .set({ weekdays: [1, 2, 3, 4, 5, 6, 7] })
      .where(and(eq(schedules.companyId, ids.companyId), eq(schedules.scope, 'company')));
    const write = await tx
      .select({ key: screenshots.storageKey, thumbKey: screenshots.thumbKey })
      .from(screenshots)
      .where(eq(screenshots.companyId, ids.companyId));
    return { day, replaced: plan.companyId !== null, ids, objects: { write, remove } };
  });
}
