/**
 * The day drawn in the chosen design (`docs/design/dashboard-directions.html`, option A):
 * eight people in six teams, a company schedule Mon–Fri 09:00–18:00, and their entries,
 * 10-minute activity blocks and screenshots. Times below are local to `opts.timezone`.
 *
 * Tests call it with MOCKUP_DAY (Thursday 2026-11-05 in Tunis, now 14:32 local). The demo seed
 * reuses it for "today": anything planned after `now` is left out, and an entry still open at
 * `now` is running, so any `now` gives a consistent day.
 *
 * Differences from the drawing, until later plans:
 * - Camille's manual 12:00–12:30 is left out (manual time comes in Plan 4).
 * - Lina has no shift on `day` (a member schedule on other days only) instead of leave (Plan 4).
 * - The owner who views the board is a ninth person, with no team and no shift on `day`.
 */
import { randomUUID } from 'node:crypto';
import { DateTime } from 'luxon';
import { BLOCK_SECONDS, type IsoWeekday } from '@quart/shared';
import type { Db } from '@/server/db/client';
import {
  activityBlocks,
  projects,
  schedules,
  screenshots,
  timeEntries,
  type Membership,
  type Team,
} from '@/server/db/schema';
import { screenshotKeys } from '@/server/screenshots';
import {
  addTeamMember,
  insertCompany,
  insertMembership,
  insertTeam,
  insertUser,
  trialEndFrom,
} from '../helpers/factories';

export const MOCKUP_DAY: { readonly day: string; readonly timezone: string; readonly now: Date } = {
  day: '2026-11-05',
  timezone: 'Africa/Tunis',
  now: new Date('2026-11-05T13:32:00Z'),
};

export type MockupPerson =
  | 'sara'
  | 'hedi'
  | 'youssef'
  | 'amine'
  | 'camille'
  | 'karim'
  | 'nour'
  | 'lina';
export type MockupTeam = 'support' | 'design' | 'developpement' | 'ventes' | 'marketing' | 'finance';

export interface MockupIds {
  companyId: string;
  projectId: string;
  /** The owner who views the board. */
  owner: Membership;
  people: Record<MockupPerson, Membership>;
  teams: Record<MockupTeam, Team>;
  /** `opts.extra`, in order. */
  extra: Membership[];
}

const TEAMS: Array<[MockupTeam, string]> = [
  ['support', 'Support'],
  ['design', 'Design'],
  ['developpement', 'Développement'],
  ['ventes', 'Ventes'],
  ['marketing', 'Marketing'],
  ['finance', 'Finance'],
];

/** `end` omitted: still running at `now`. `idle` ranges sit inside the entry (kept idle time). */
export interface PlannedEntry {
  start: string;
  end?: string;
  idle?: Array<[string, string]>;
}

/** Someone added on top of the drawing, e.g. the demo seed's long-name member. */
export interface ExtraPerson {
  name: string;
  /** A team of that name is created for them. */
  team: string;
  activity?: number;
  entries: PlannedEntry[];
  /** A fixed address instead of a random one. */
  email?: string;
}

interface PlannedPerson {
  key: MockupPerson;
  name: string;
  team: MockupTeam;
  /** Day activity (Σ active / Σ tracked) the blocks are built to. */
  activity?: number;
  entries: PlannedEntry[];
  /** No shift on `day`. */
  off?: true;
}

const PEOPLE: PlannedPerson[] = [
  {
    key: 'sara',
    name: 'Sara Mansour',
    team: 'support',
    activity: 0.74,
    entries: [{ start: '08:05', end: '12:27', idle: [['12:10', '12:27']] }, { start: '13:12' }],
  },
  {
    key: 'hedi',
    name: 'Hédi Gharbi',
    team: 'developpement',
    activity: 0.81,
    entries: [{ start: '08:00', end: '12:00' }, { start: '12:45' }],
  },
  {
    key: 'youssef',
    name: 'Youssef Ben Ali',
    team: 'design',
    activity: 0.77,
    entries: [{ start: '09:00', end: '13:00', idle: [['11:30', '11:45']] }, { start: '13:45' }],
  },
  {
    key: 'amine',
    name: 'Amine Khelifi',
    team: 'developpement',
    activity: 0.58,
    entries: [
      {
        start: '08:24',
        idle: [
          ['10:00', '10:36'],
          ['12:30', '13:24'],
        ],
      },
    ],
  },
  {
    key: 'camille',
    name: 'Camille Roux',
    team: 'ventes',
    activity: 0.69,
    entries: [{ start: '09:15', end: '12:00' }, { start: '14:00' }],
  },
  {
    key: 'karim',
    name: 'Karim Haddad',
    team: 'support',
    activity: 0.62,
    entries: [{ start: '08:00', end: '11:54', idle: [['11:00', '11:54']] }],
  },
  { key: 'nour', name: 'Nour Jaziri', team: 'marketing', entries: [] },
  { key: 'lina', name: 'Lina Trabelsi', team: 'finance', entries: [], off: true },
];

const BLOCK_MS = BLOCK_SECONDS * 1000;
const OFFICE = { weekdays: [1, 2, 3, 4, 5] as IsoWeekday[], startMinute: 540, endMinute: 1080 };

const overlapMs = (a: number, b: number, c: number, d: number) =>
  Math.max(0, Math.min(b, d) - Math.max(a, c));

export async function seedMockupDay(
  db: Db,
  opts: {
    day: string;
    timezone: string;
    now: Date;
    extra?: ExtraPerson[];
    /** Fixed addresses instead of random ones (the demo seed's). */
    emails?: Partial<Record<MockupPerson | 'owner', string>>;
  },
): Promise<MockupIds> {
  const { day, timezone, now } = opts;
  const nowMs = now.getTime();
  const midnight = DateTime.fromISO(day, { zone: timezone });
  if (!midnight.isValid) throw new RangeError(`Invalid day or time zone: ${day} ${timezone}`);
  const at = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return midnight.set({ hour: h, minute: m }).toMillis();
  };
  // A schedule that never has a shift on `day`, to stand in for leave until Plan 4.
  const offDays: IsoWeekday[] = midnight.weekday >= 6 ? [1, 2, 3, 4, 5] : [6, 7];

  // a trial started at `now`, so the seller console shows the demo with a real end date
  const company = await insertCompany(db, { name: 'Atelier Carthage', timezone, trialEndsAt: trialEndFrom(now) });
  await db.insert(schedules).values({ companyId: company.id, scope: 'company', ...OFFICE });
  const [project] = await db
    .insert(projects)
    .values({ companyId: company.id, name: 'Clients' })
    .returning();

  const teams = {} as Record<MockupTeam, Team>;
  for (const [key, name] of TEAMS) teams[key] = await insertTeam(db, company.id, name);

  const email = (address: string | undefined) => (address ? { email: address } : {});
  const ownerUser = await insertUser(db, {
    name: 'Malek Chebbi',
    locale: 'fr',
    ...email(opts.emails?.owner),
  });
  const owner = await insertMembership(db, company.id, ownerUser.id, 'owner');
  await db.insert(schedules).values({
    companyId: company.id,
    scope: 'member',
    membershipId: owner.id,
    ...OFFICE,
    weekdays: offDays,
  });

  const people = {} as Record<MockupPerson, Membership>;
  const extra: Membership[] = [];
  const entryRows: Array<typeof timeEntries.$inferInsert> = [];
  const blockRows: Array<typeof activityBlocks.$inferInsert> = [];
  const shotRows: Array<typeof screenshots.$inferInsert> = [];

  const everyone: Array<
    Omit<PlannedPerson, 'key' | 'team'> & { key?: MockupPerson; team: Team; email?: string }
  > = PEOPLE.map((p) => ({ ...p, team: teams[p.team], email: opts.emails?.[p.key] }));
  for (const p of opts.extra ?? []) {
    everyone.push({ ...p, team: await insertTeam(db, company.id, p.team) });
  }

  for (const person of everyone) {
    const user = await insertUser(db, { name: person.name, locale: 'fr', ...email(person.email) });
    const membership = await insertMembership(db, company.id, user.id, 'employee');
    if (person.key) people[person.key] = membership;
    else extra.push(membership);
    await addTeamMember(db, person.team, membership.id);
    if (person.off) {
      await db.insert(schedules).values({
        companyId: company.id,
        scope: 'member',
        membershipId: membership.id,
        ...OFFICE,
        weekdays: offDays,
      });
    }

    // Each 10-minute slot of each entry: the part of it inside the entry, and its idle ms.
    const planned: Array<{ slot: number; entryId: string; from: number; to: number; idle: number }> =
      [];
    for (const entry of person.entries) {
      const start = at(entry.start);
      if (start >= nowMs) continue; // not started yet at `now`
      const plannedEnd = entry.end === undefined ? Infinity : at(entry.end);
      const running = plannedEnd > nowMs;
      const end = running ? nowMs : plannedEnd;
      const id = randomUUID();
      entryRows.push({
        id,
        companyId: company.id,
        membershipId: membership.id,
        projectId: project!.id,
        startedAt: new Date(start),
        endedAt: running ? null : new Date(end),
        source: 'desktop',
        workDay: day,
      });
      for (let slot = Math.floor(start / BLOCK_MS) * BLOCK_MS; slot < end; slot += BLOCK_MS) {
        // The slot in progress is uploaded when it ends.
        if (running && slot + BLOCK_MS > nowMs) break;
        const from = Math.max(slot, start);
        const to = Math.min(slot + BLOCK_MS, end);
        const idle = (entry.idle ?? []).reduce(
          (sum, [a, b]) => sum + overlapMs(from, to, at(a), at(b)),
          0,
        );
        planned.push({ slot, entryId: id, from, to, idle });
      }
    }

    // Spread active time over the non-idle part so the day lands on the planned activity.
    const tracked = planned.reduce((s, b) => s + (b.to - b.from), 0);
    const working = planned.reduce((s, b) => s + (b.to - b.from - b.idle), 0);
    const ratio = working > 0 ? Math.min(1, ((person.activity ?? 0) * tracked) / working) : 0;
    let worked = 0;
    for (const b of planned) {
      const trackedSeconds = Math.round((b.to - b.from) / 1000);
      const idleSeconds = Math.round(b.idle / 1000);
      const activeSeconds = Math.round((trackedSeconds - idleSeconds) * ratio);
      blockRows.push({
        companyId: company.id,
        membershipId: membership.id,
        timeEntryId: b.entryId,
        blockStart: new Date(b.slot),
        workDay: day,
        trackedSeconds,
        activeSeconds,
        keyboardSeconds: Math.round(activeSeconds * 0.4),
        mouseSeconds: Math.round(activeSeconds * 0.75),
        idleSeconds,
      });
      // A screenshot in every third working block, halfway through it.
      if (idleSeconds * 2 > trackedSeconds) continue;
      if (worked++ % 3 !== 0) continue;
      const takenAt = Math.round((b.from + (b.to - b.from) / 2) / 1000) * 1000;
      // The keys the API gives an upload, so the storage layer accepts them.
      const shotId = randomUUID();
      const { key, thumbKey } = screenshotKeys(company.id, membership.id, new Date(b.slot), shotId);
      shotRows.push({
        id: shotId,
        companyId: company.id,
        membershipId: membership.id,
        blockStart: new Date(b.slot),
        takenAt: new Date(takenAt),
        storageKey: key,
        thumbKey,
      });
    }
  }

  if (entryRows.length) await db.insert(timeEntries).values(entryRows);
  if (blockRows.length) await db.insert(activityBlocks).values(blockRows);
  if (shotRows.length) await db.insert(screenshots).values(shotRows);

  return { companyId: company.id, projectId: project!.id, owner, people, teams, extra };
}
