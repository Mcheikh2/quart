import { randomUUID } from 'node:crypto';
import { and, eq, isNull, type Logger } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Schedule } from '@quart/shared';
import {
  LATE_GRACE_MINUTES,
  LOW_ACTIVITY_THRESHOLD,
  LOW_ACTIVITY_WINDOW_MINUTES,
  TODO_LIMIT,
  getBoard,
  type Board,
  type BoardRow,
} from '@/server/board';
import { signUpCompany } from '@/server/companies';
import { closeDb, type Db } from '@/server/db/client';
import {
  activityBlocks,
  memberships,
  projects,
  schedules,
  screenshots,
  teamMembers,
  timeEntries,
  users,
  type Membership,
} from '@/server/db/schema';
import { nowPct } from '@/app/(app)/today/view';
import { createTestDb } from './helpers/db';
import {
  addTeamManager,
  addTeamMember,
  insertCompany,
  insertMembership,
  insertTeam,
  insertUser,
  viewerFor,
} from './helpers/factories';
import { MOCKUP_DAY, seedMockupDay, type MockupIds } from './fixtures/mockup-day';

const { day: DAY, timezone: TZ, now: NOW } = MOCKUP_DAY;
const MIN = 60_000;

/** Wall-clock time of an ISO instant in a zone, e.g. `14:32`. */
const local = (iso: string, zone = TZ) => DateTime.fromISO(iso, { zone }).toFormat('HH:mm');
const localDateTime = (iso: string, zone = TZ) =>
  DateTime.fromISO(iso, { zone }).toFormat("yyyy-MM-dd'T'HH:mm");

function rowOf(board: Board, membershipId: string): BoardRow {
  const row = board.rows.find((r) => r.membershipId === membershipId);
  if (!row) throw new Error(`no row for ${membershipId}`);
  return row;
}

/** Counts the SQL statements `run` sends, through Drizzle's per-session logger. */
async function countQueries<T>(db: Db, run: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const session = db._.session as unknown as { logger: Logger };
  const original = session.logger;
  let queries = 0;
  session.logger = { logQuery: () => void queries++ };
  try {
    const result = await run();
    return { result, queries };
  } finally {
    session.logger = original;
  }
}

describe('Today board', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  async function addPerson(
    companyId: string,
    opts: {
      name: string;
      timezone?: string;
      role?: Membership['role'];
      status?: Membership['status'];
    },
  ): Promise<Membership> {
    const user = await insertUser(db, { name: opts.name, timezone: opts.timezone ?? null });
    return insertMembership(db, companyId, user.id, opts.role ?? 'employee', opts.status);
  }

  async function addMemberSchedule(companyId: string, membershipId: string, s: Schedule) {
    await db.insert(schedules).values({ companyId, scope: 'member', membershipId, ...s });
  }

  async function addEntry(
    ids: { companyId: string; projectId: string },
    membershipId: string,
    startedAt: string,
    endedAt: string | null,
    workDay = DAY,
  ): Promise<string> {
    const id = randomUUID();
    await db.insert(timeEntries).values({
      id,
      companyId: ids.companyId,
      membershipId,
      projectId: ids.projectId,
      startedAt: new Date(startedAt),
      endedAt: endedAt ? new Date(endedAt) : null,
      source: 'desktop',
      workDay,
    });
    return id;
  }

  describe('the mockup day, viewed by the owner', () => {
    let ids: MockupIds;
    let board: Board;
    beforeEach(async () => {
      ids = await seedMockupDay(db, MOCKUP_DAY);
      board = await getBoard(db, viewerFor(ids.owner), { now: NOW });
    });

    it('Sara: working, kept idle counts as worked, 74 % activity', () => {
      const sara = rowOf(board, ids.people.sara.id);
      expect(sara.status).toBe('working');
      expect(sara.name).toBe('Sara Mansour');
      expect(sara.teams).toEqual(['Support']);
      // 08:05→12:27 (4 h 22, with 17 min of kept idle) + 13:12→14:32 (1 h 20) = 5 h 42
      expect(Math.abs(sara.workedSeconds - 20_520)).toBeLessThanOrEqual(60);
      expect(sara.activity).not.toBeNull();
      expect(Math.abs(sara.activity! - 0.74)).toBeLessThanOrEqual(0.01);
      expect(sara.expectedStart).toBe('2026-11-05T08:00:00.000Z');
      expect(sara.stoppedAt).toBeNull();
    });

    it('Sara: blocks cut to each entry, idle blocks marked, neighbours merged, running to now', () => {
      const sara = rowOf(board, ids.people.sara.id);
      expect(sara.segments).toEqual([
        { start: '2026-11-05T07:05:00.000Z', end: '2026-11-05T11:10:00.000Z', kind: 'work' },
        { start: '2026-11-05T11:10:00.000Z', end: '2026-11-05T11:27:00.000Z', kind: 'idle' },
        { start: '2026-11-05T12:12:00.000Z', end: NOW.toISOString(), kind: 'work' },
      ]);
    });

    it('Karim: stopped at 11:54, after idle', () => {
      const karim = rowOf(board, ids.people.karim.id);
      expect(karim.status).toBe('stopped');
      expect(karim.stoppedAt).not.toBeNull();
      expect(local(karim.stoppedAt!)).toBe('11:54');
      expect(karim.segments.map((s) => [local(s.start), local(s.end), s.kind])).toEqual([
        ['08:00', '11:00', 'work'],
        ['11:00', '11:54', 'idle'],
      ]);
    });

    it('Nour: late, with a late to-do', () => {
      const nour = rowOf(board, ids.people.nour.id);
      expect(nour.status).toBe('late');
      expect(nour.segments).toEqual([]);
      expect(nour.workedSeconds).toBe(0);
      expect(nour.trackedSeconds).toBe(0);
      expect(nour.activity).toBeNull();
      expect(local(nour.expectedStart!)).toBe('09:00');
      expect(board.todo).toContainEqual({
        kind: 'late',
        membershipId: ids.people.nour.id,
        name: 'Nour Jaziri',
        expectedStart: nour.expectedStart,
      });
    });

    it('Amine: a low-activity to-do over the last two hours', () => {
      const item = board.todo.find((t) => t.kind === 'low_activity');
      expect(item).toBeDefined();
      if (item?.kind !== 'low_activity') throw new Error('unreachable');
      expect(item.membershipId).toBe(ids.people.amine.id);
      expect(item.name).toBe('Amine Khelifi');
      expect(item.activity).toBeLessThan(LOW_ACTIVITY_THRESHOLD);
      expect(item.sinceMinutes).toBe(LOW_ACTIVITY_WINDOW_MINUTES);
      expect(item.teamActivity).toBe(board.teamActivity);
      expect(Math.abs(rowOf(board, ids.people.amine.id).activity! - 0.58)).toBeLessThanOrEqual(0.01);
    });

    it('the late item comes before the low-activity item, and nothing else is due', () => {
      expect(board.todo.map((t) => [t.kind, t.membershipId])).toEqual([
        ['late', ids.people.nour.id],
        ['low_activity', ids.people.amine.id],
      ]);
    });

    it('axis 08:00–20:00 local', () => {
      expect(board.timezone).toBe(TZ);
      expect(board.day).toBe(DAY);
      expect(localDateTime(board.axis.start)).toBe('2026-11-05T08:00');
      expect(localDateTime(board.axis.end)).toBe('2026-11-05T20:00');
      expect(board.axis).toEqual({
        start: '2026-11-05T07:00:00.000Z',
        end: '2026-11-05T19:00:00.000Z',
      });
    });

    it('Lina has no shift today and the owner neither: both off', () => {
      const lina = rowOf(board, ids.people.lina.id);
      expect(lina.status).toBe('off');
      expect(lina.expectedStart).toBeNull();
      expect(rowOf(board, ids.owner.id).status).toBe('off');
      expect(board.counts).toEqual({ working: 5, stopped: 1, late: 1, not_started: 0, off: 2 });
    });

    it('everyone else is working, with their own hours and activity', () => {
      const expected: Array<[keyof MockupIds['people'], number, number]> = [
        // [person, worked seconds, activity]: hours are the sum of entries up to 14:32
        ['hedi', (240 + 107) * 60, 0.81],
        ['youssef', (240 + 47) * 60, 0.77],
        ['amine', 368 * 60, 0.58],
        ['camille', (165 + 32) * 60, 0.69],
      ];
      for (const [key, worked, activity] of expected) {
        const row = rowOf(board, ids.people[key].id);
        expect(row.status, key).toBe('working');
        expect(row.workedSeconds, key).toBe(worked);
        expect(Math.abs(row.activity! - activity), key).toBeLessThanOrEqual(0.01);
      }
    });

    it('team activity is the mean of the rows that have one', () => {
      const values = board.rows.map((r) => r.activity).filter((a): a is number => a !== null);
      expect(values).toHaveLength(6);
      expect(board.teamActivity).toBeCloseTo(values.reduce((a, b) => a + b, 0) / values.length, 10);
      expect(board.teamActivity!).toBeGreaterThan(0.69);
      expect(board.teamActivity!).toBeLessThan(0.71);
    });

    it('rows grouped by first team (A–Z, no team last), then status, then name', () => {
      expect(board.rows.map((r) => r.name)).toEqual([
        'Youssef Ben Ali', // Design
        'Amine Khelifi', // Développement
        'Hédi Gharbi',
        'Lina Trabelsi', // Finance
        'Nour Jaziri', // Marketing
        'Sara Mansour', // Support: working first
        'Karim Haddad', //          then stopped
        'Camille Roux', // Ventes
        'Malek Chebbi', // no team
      ]);
    });

    it('screenshot times: non-deleted ones inside the day’s entries, sorted', async () => {
      const sara = ids.people.sara;
      const kept = await db
        .select({ takenAt: screenshots.takenAt })
        .from(screenshots)
        .where(and(eq(screenshots.membershipId, sara.id), isNull(screenshots.deletedAt)));
      expect(kept.length).toBeGreaterThan(3);
      const shot = (takenAt: string, deletedAt: Date | null = null) => ({
        companyId: ids.companyId,
        membershipId: sara.id,
        blockStart: new Date(Math.floor(Date.parse(takenAt) / (10 * MIN)) * 10 * MIN),
        takenAt: new Date(takenAt),
        storageKey: 'k',
        thumbKey: 't',
        deletedAt,
      });
      await db.insert(screenshots).values([
        shot('2026-11-05T09:31:00Z', new Date('2026-11-05T10:00:00Z')), // deleted
        shot('2026-11-05T11:50:00Z'), // in Sara's lunch gap, outside any entry
        shot('2026-11-04T09:00:00Z'), // another day
      ]);

      const again = rowOf(await getBoard(db, viewerFor(ids.owner), { now: NOW }), sara.id);
      const expected = kept.map((s) => s.takenAt.toISOString()).sort();
      expect(again.screenshotTimes).toEqual(expected);
      expect([...again.screenshotTimes].sort()).toEqual(again.screenshotTimes);
      expect(rowOf(board, ids.people.nour.id).screenshotTimes).toEqual([]);
    });

    it('day defaults to the viewer’s local date of now', async () => {
      const lateEvening = new Date('2026-11-05T23:30:00Z'); // 00:30 on the 6th in Tunis
      const next = await getBoard(db, viewerFor(ids.owner), { now: lateEvening });
      expect(next.day).toBe('2026-11-06');
      expect(next.rows.every((r) => r.segments.length === 0)).toBe(true);
      // Timers still running from the 5th: working now, with hours and activity left on the 5th.
      for (const key of ['sara', 'hedi', 'youssef', 'amine', 'camille'] as const) {
        const row = rowOf(next, ids.people[key].id);
        expect(row.status, key).toBe('working');
        expect(row.stoppedAt, key).toBeNull();
        expect(row.workedSeconds, key).toBe(0);
        expect(row.activity, key).toBeNull();
      }
      const status = (key: keyof MockupIds['people']) => rowOf(next, ids.people[key].id).status;
      expect(status('karim')).toBe('not_started'); // Friday 09:00 is still ahead
      expect(status('nour')).toBe('not_started');
      expect(status('lina')).toBe('off');
      expect(next.counts).toEqual({ working: 5, stopped: 0, late: 0, not_started: 2, off: 2 });
      expect(next.todo).toEqual([]);
    });

    it('a past day: entries of that day only, and the axis ignores now', async () => {
      const past = await getBoard(db, viewerFor(ids.owner), { day: '2026-11-04', now: NOW });
      expect(past.day).toBe('2026-11-04');
      expect(past.rows.every((r) => r.segments.length === 0 && r.workedSeconds === 0)).toBe(true);
      // Today's running timers don't make anyone working on a past day.
      expect(past.rows.some((r) => r.status === 'working')).toBe(false);
      expect(localDateTime(past.axis.start)).toBe('2026-11-04T08:00');
      expect(localDateTime(past.axis.end)).toBe('2026-11-04T20:00');
      expect(past.earlierRunningDay).toBeNull();
    });

    it('a past day lists nobody as late in To do, though their rows still say so', async () => {
      const past = await getBoard(db, viewerFor(ids.owner), { day: '2026-11-04', now: NOW });
      // Wednesday was a work day nobody clocked in on.
      expect(rowOf(past, ids.people.nour.id).status).toBe('late');
      expect(past.todo).toEqual([]);
      expect(past.todoTotal).toBe(0);
      // Today's board still lists them.
      expect(board.todo.map((t) => [t.kind, t.membershipId])).toContainEqual([
        'late',
        ids.people.nour.id,
      ]);
    });

    it('rejects a malformed day', async () => {
      for (const day of ['2026-13-01', '05/11/2026', '2026-11-5', '']) {
        await expect(getBoard(db, viewerFor(ids.owner), { day, now: NOW })).rejects.toMatchObject({
          code: 'validation',
          status: 422,
        });
      }
    });
  });

  describe('time zones', () => {
    it('each member’s expected start and late check use their own time zone', async () => {
      const ids = await seedMockupDay(db, MOCKUP_DAY);
      // 09:00 in Toronto (UTC−5) is 14:00 UTC, so at 13:32 UTC they are not late yet.
      const toronto = await addPerson(ids.companyId, {
        name: 'Zoé Tremblay',
        timezone: 'America/Toronto',
      });
      // 09:00 in Tokyo (UTC+9) is 00:00 UTC: long past.
      const tokyo = await addPerson(ids.companyId, { name: 'Yui Sato', timezone: 'Asia/Tokyo' });

      const board = await getBoard(db, viewerFor(ids.owner), { now: NOW });
      const z = rowOf(board, toronto.id);
      expect(z.status).toBe('not_started');
      expect(z.expectedStart).toBe('2026-11-05T14:00:00.000Z');
      const y = rowOf(board, tokyo.id);
      expect(y.status).toBe('late');
      expect(y.expectedStart).toBe('2026-11-05T00:00:00.000Z');
      expect(board.todo.filter((t) => t.kind === 'late').map((t) => t.membershipId)).toEqual([
        tokyo.id, // the earliest expected start first
        ids.people.nour.id,
      ]);
      // Shown on the viewer's clock: Tokyo's 09:00 is 01:00 here, Toronto's 18:00 is midnight.
      expect(localDateTime(board.axis.start)).toBe('2026-11-05T01:00');
      expect(localDateTime(board.axis.end)).toBe('2026-11-06T00:00');
    });

    it('the late check waits for the grace period', async () => {
      const ids = await seedMockupDay(db, MOCKUP_DAY);
      const viewer = viewerFor(ids.owner);
      const nour = ids.people.nour.id;
      const at = (iso: string) => getBoard(db, viewer, { now: new Date(iso) });
      expect(LATE_GRACE_MINUTES).toBe(15);
      expect(rowOf(await at('2026-11-05T08:15:00Z'), nour).status).toBe('not_started');
      expect(rowOf(await at('2026-11-05T08:15:01Z'), nour).status).toBe('late');
    });

    it('the axis and labels follow the viewer’s time zone', async () => {
      const ids = await seedMockupDay(db, MOCKUP_DAY);
      const viewer = viewerFor(ids.owner, { timezone: 'America/Toronto' });
      const board = await getBoard(db, viewer, { now: NOW });
      expect(board.timezone).toBe('America/Toronto');
      expect(board.day).toBe('2026-11-05'); // 08:32 in Toronto
      // Earliest segment 08:00 Tunis = 02:00 Toronto; the day's 20:00 in Toronto is the latest.
      expect(board.axis).toEqual({
        start: '2026-11-05T07:00:00.000Z',
        end: '2026-11-06T01:00:00.000Z',
      });
      expect(localDateTime(board.axis.start, 'America/Toronto')).toBe('2026-11-05T02:00');
      // Statuses still use each member's own zone.
      expect(rowOf(board, ids.people.nour.id).status).toBe('late');
      expect(rowOf(board, ids.people.nour.id).expectedStart).toBe('2026-11-05T08:00:00.000Z');
    });

    it('night-shift member extends axis past midnight', async () => {
      const ids = await seedMockupDay(db, MOCKUP_DAY);
      const night = await addPerson(ids.companyId, { name: 'Omar Night' });
      await addMemberSchedule(ids.companyId, night.id, {
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startMinute: 22 * 60,
        endMinute: 6 * 60,
      });
      const board = await getBoard(db, viewerFor(ids.owner), { now: NOW });
      expect(rowOf(board, night.id).status).toBe('not_started');
      expect(localDateTime(rowOf(board, night.id).expectedStart!)).toBe('2026-11-05T22:00');
      expect(localDateTime(board.axis.start)).toBe('2026-11-05T08:00');
      expect(localDateTime(board.axis.end)).toBe('2026-11-06T06:00');
      expect(board.axis.end).toBe('2026-11-06T05:00:00.000Z');
    });
  });

  describe('a timer running on another work day', () => {
    async function smallCompany(over: { schedule?: boolean } = {}) {
      const company = await insertCompany(db, { timezone: TZ });
      if (over.schedule) {
        await db.insert(schedules).values({
          companyId: company.id,
          scope: 'company',
          weekdays: [1, 2, 3, 4, 5],
          startMinute: 9 * 60,
          endMinute: 18 * 60,
        });
      }
      const owner = await addPerson(company.id, { name: 'Owner', role: 'owner' });
      const [project] = await db
        .insert(projects)
        .values({ companyId: company.id, name: 'P' })
        .returning();
      return { company, owner, ids: { companyId: company.id, projectId: project!.id } };
    }

    it('a night shift still running after midnight is working on the default board', async () => {
      const { company, owner, ids } = await smallCompany();
      const night = await addPerson(company.id, { name: 'Omar Night' });
      await addMemberSchedule(company.id, night.id, {
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startMinute: 22 * 60,
        endMinute: 6 * 60,
      });
      // Wednesday's shift, closed; Thursday's, started 22:00 local and still running.
      await addEntry(ids, night.id, '2026-11-04T21:00:00Z', '2026-11-05T05:00:00Z', '2026-11-04');
      const running = await addEntry(ids, night.id, '2026-11-05T21:00:00Z', null, '2026-11-05');
      await db.insert(activityBlocks).values({
        companyId: company.id,
        membershipId: night.id,
        timeEntryId: running,
        blockStart: new Date('2026-11-05T21:00:00Z'),
        workDay: '2026-11-05',
        trackedSeconds: 600,
        activeSeconds: 60,
        keyboardSeconds: 0,
        mouseSeconds: 0,
        idleSeconds: 0,
      });
      const now = new Date('2026-11-06T01:00:00Z'); // 02:00 on Friday in Tunis
      const viewer = viewerFor(owner);

      const today = await getBoard(db, viewer, { now });
      expect(today.day).toBe('2026-11-06');
      const row = rowOf(today, night.id);
      expect(row.status).toBe('working');
      expect(row.stoppedAt).toBeNull();
      // Its hours, segments and activity stay on Thursday, the day the shift started.
      expect(row.segments).toEqual([]);
      expect(row.workedSeconds).toBe(0);
      expect(row.activity).toBeNull();
      expect(row.expectedStart).toBe('2026-11-06T21:00:00.000Z'); // tonight's shift
      expect(today.todo).toEqual([]);

      // Thursday's board, viewed on Friday: the shift's own entry still shows, running to now.
      const thursday = rowOf(await getBoard(db, viewer, { day: '2026-11-05', now }), night.id);
      expect(thursday.status).toBe('working');
      expect(thursday.segments).toEqual([
        { start: '2026-11-05T21:00:00.000Z', end: now.toISOString(), kind: 'work' },
      ]);
      expect(thursday.workedSeconds).toBe(4 * 3600);

      // Wednesday's board: Thursday's running timer does not make them working there.
      const wednesday = rowOf(await getBoard(db, viewer, { day: '2026-11-04', now }), night.id);
      expect(wednesday.status).toBe('stopped');
      expect(wednesday.stoppedAt).toBe('2026-11-05T05:00:00.000Z');
      expect(wednesday.segments).toEqual([
        { start: '2026-11-04T21:00:00.000Z', end: '2026-11-05T05:00:00.000Z', kind: 'work' },
      ]);
      expect(wednesday.workedSeconds).toBe(8 * 3600);
    });

    it('a night worker at 02:00: today points to the shift’s day, whose board has the bar and the now-line', async () => {
      const { company, owner, ids } = await smallCompany({ schedule: true });
      const night = await addPerson(company.id, { name: 'Omar Night' });
      await addMemberSchedule(company.id, night.id, {
        weekdays: [1, 2, 3, 4, 5, 6, 7],
        startMinute: 22 * 60,
        endMinute: 6 * 60,
      });
      await addEntry(ids, night.id, '2026-11-05T21:00:00Z', null, '2026-11-05');
      const now = new Date('2026-11-06T01:00:00Z'); // 02:00 on Friday in Tunis
      const viewer = viewerFor(owner);

      const today = await getBoard(db, viewer, { now });
      expect(today.day).toBe('2026-11-06');
      expect(rowOf(today, night.id).status).toBe('working');
      expect(today.earlierRunningDay).toBe('2026-11-05');
      // The now-line has its place on today's axis, six hours before the usual 08:00.
      expect(localDateTime(today.axis.start)).toBe('2026-11-06T02:00');
      expect(nowPct(today.axis, now.toISOString())).not.toBeNull();

      // ?day=2026-11-05: the shift's bar runs to now, and so does the axis.
      const yesterday = await getBoard(db, viewer, { day: '2026-11-05', now });
      expect(yesterday.earlierRunningDay).toBeNull();
      expect(rowOf(yesterday, night.id).segments).toEqual([
        { start: '2026-11-05T21:00:00.000Z', end: now.toISOString(), kind: 'work' },
      ]);
      expect(nowPct(yesterday.axis, now.toISOString())).not.toBeNull();
      // Its late To-dos would be stale news: that day is over for the day staff.
      expect(yesterday.todo.filter((t) => t.kind === 'late')).toEqual([]);
    });

    it('only the latest earlier day still running is pointed to', async () => {
      const { company, owner, ids } = await smallCompany();
      const a = await addPerson(company.id, { name: 'Forgot Monday' });
      const b = await addPerson(company.id, { name: 'Night Wednesday' });
      await addEntry(ids, a.id, '2026-11-02T08:00:00Z', null, '2026-11-02');
      await addEntry(ids, b.id, '2026-11-04T21:00:00Z', null, '2026-11-04');
      const board = await getBoard(db, viewerFor(owner), { now: NOW });
      expect(board.earlierRunningDay).toBe('2026-11-04');
      // A timer running on a later day (a far zone's tomorrow) is not an earlier shift.
      const c = await addPerson(company.id, { name: 'Tokyo Tomorrow', timezone: 'Asia/Tokyo' });
      await db.delete(timeEntries).where(isNull(timeEntries.endedAt));
      await addEntry(ids, c.id, '2026-11-05T13:00:00Z', null, '2026-11-06');
      expect((await getBoard(db, viewerFor(owner), { now: NOW })).earlierRunningDay).toBeNull();
    });

    it('before 08:00 with nobody in yet, the axis still reaches back to now', async () => {
      const { owner } = await smallCompany({ schedule: true });
      const now = new Date('2026-11-05T05:30:00Z'); // 06:30 on Thursday in Tunis
      const board = await getBoard(db, viewerFor(owner), { now });
      expect(board.rows.every((r) => r.segments.length === 0)).toBe(true);
      expect(localDateTime(board.axis.start)).toBe('2026-11-05T06:00');
      expect(localDateTime(board.axis.end)).toBe('2026-11-05T20:00');
      expect(nowPct(board.axis, now.toISOString())).not.toBeNull();
    });

    it('a Tokyo member who started their next day is working for a Tunis viewer at 23:30', async () => {
      const { company, owner, ids } = await smallCompany({ schedule: true });
      const tokyo = await addPerson(company.id, { name: 'Yui Sato', timezone: 'Asia/Tokyo' });
      // Thursday 09:00–18:00 in Tokyo, closed; Friday from 07:00 in Tokyo, running.
      await addEntry(ids, tokyo.id, '2026-11-05T00:00:00Z', '2026-11-05T09:00:00Z', '2026-11-05');
      await addEntry(ids, tokyo.id, '2026-11-05T22:00:00Z', null, '2026-11-06');
      const tunis = await addPerson(company.id, { name: 'Sami Tunis' });
      await addEntry(ids, tunis.id, '2026-11-05T08:00:00Z', '2026-11-05T16:00:00Z', '2026-11-05');

      const now = new Date('2026-11-05T22:30:00Z'); // 23:30 on Thursday in Tunis
      const board = await getBoard(db, viewerFor(owner), { now });
      expect(board.day).toBe('2026-11-05');
      const row = rowOf(board, tokyo.id);
      expect(row.status).toBe('working');
      expect(row.stoppedAt).toBeNull();
      expect(row.workedSeconds).toBe(9 * 3600); // Thursday's entry only
      expect(row.segments).toEqual([
        { start: '2026-11-05T00:00:00.000Z', end: '2026-11-05T09:00:00.000Z', kind: 'work' },
      ]);
      expect(rowOf(board, tunis.id).status).toBe('stopped');
      expect(board.counts.working).toBe(1);
    });
  });

  describe('who is on the board', () => {
    it('manager sees only their teams', async () => {
      const ids = await seedMockupDay(db, MOCKUP_DAY);
      const manager = await addPerson(ids.companyId, { name: 'Rania Manager', role: 'manager' });
      await addTeamManager(db, ids.teams.support, manager.id);
      const board = await getBoard(db, viewerFor(manager), { now: NOW });
      expect(board.rows.map((r) => r.membershipId).sort()).toEqual(
        [ids.people.sara.id, ids.people.karim.id, manager.id].sort(),
      );
      // The manager's own row counts too: no shift started, so late. But nobody gets a To-do
      // about themselves.
      expect(rowOf(board, manager.id).status).toBe('late');
      expect(board.todo).toEqual([]);
      expect(board.todoTotal).toBe(0);
    });

    it('employee sees only own row', async () => {
      const ids = await seedMockupDay(db, MOCKUP_DAY);
      const board = await getBoard(db, viewerFor(ids.people.amine), { now: NOW });
      expect(board.rows.map((r) => r.membershipId)).toEqual([ids.people.amine.id]);
      expect(board.counts).toEqual({ working: 1, stopped: 0, late: 0, not_started: 0, off: 0 });
      expect(board.teamActivity).toBe(board.rows[0]!.activity);
      // Amine's own low activity is not a To-do for Amine.
      expect(board.todo).toEqual([]);
    });

    it('never shows another company', async () => {
      const ids = await seedMockupDay(db, MOCKUP_DAY);
      const other = await seedMockupDay(db, MOCKUP_DAY);
      const board = await getBoard(db, viewerFor(ids.owner), { now: NOW });
      const otherIds = new Set([other.owner.id, ...Object.values(other.people).map((m) => m.id)]);
      expect(board.rows).toHaveLength(9);
      expect(board.rows.some((r) => otherIds.has(r.membershipId))).toBe(false);
    });

    it('empty company board', async () => {
      const signedUp = await signUpCompany(db, {
        companyName: 'Vide',
        ownerName: 'Seule Personne',
        email: 'seule@example.com',
        password: 'correct horse battery',
        locale: 'fr',
        timezone: TZ,
        now: NOW,
      });
      const [owner] = await db
        .select()
        .from(memberships)
        .where(eq(memberships.id, signedUp.membershipId));
      const board = await getBoard(db, viewerFor(owner!), { now: NOW });
      expect(board.rows).toHaveLength(1);
      const row = board.rows[0]!;
      expect(['not_started', 'late']).toContain(row.status);
      expect(row.status).toBe('late'); // 09:00 + 15 min is long past at 14:32
      expect(row.segments).toEqual([]);
      expect(row.screenshotTimes).toEqual([]);
      expect(row.workedSeconds).toBe(0);
      expect(row.activity).toBeNull();
      expect(row.teams).toEqual([]);
      expect(board.teamActivity).toBeNull();
      // Late, but nobody gets a To-do about themselves.
      expect(board.todo).toEqual([]);
      expect(board.todoTotal).toBe(0);
      expect(board.axis).toEqual({
        start: '2026-11-05T07:00:00.000Z',
        end: '2026-11-05T19:00:00.000Z',
      });

      // Before 09:15 the same person is not started; late in the evening the axis reaches now.
      const morning = await getBoard(db, viewerFor(owner!), { now: new Date('2026-11-05T06:30:00Z') });
      expect(morning.rows[0]!.status).toBe('not_started');
      expect(morning.todo).toEqual([]);
      const evening = await getBoard(db, viewerFor(owner!), { now: new Date('2026-11-05T21:10:00Z') });
      expect(localDateTime(evening.axis.end)).toBe('2026-11-05T23:00');
    });

    it('deactivated member with history still on that day’s board', async () => {
      const ids = await seedMockupDay(db, MOCKUP_DAY);
      const gone = await addPerson(ids.companyId, { name: 'Ancien Collègue', status: 'deactivated' });
      await addTeamMember(db, ids.teams.support, gone.id);
      await addEntry(ids, gone.id, '2026-11-05T07:00:00Z', '2026-11-05T09:00:00Z');
      const goneLongAgo = await addPerson(ids.companyId, {
        name: 'Parti Avant',
        status: 'deactivated',
      });
      await addEntry(ids, goneLongAgo.id, '2026-11-04T07:00:00Z', '2026-11-04T09:00:00Z', '2026-11-04');

      const board = await getBoard(db, viewerFor(ids.owner), { now: NOW });
      const row = rowOf(board, gone.id);
      expect(row.status).toBe('stopped');
      expect(row.workedSeconds).toBe(7200);
      expect(local(row.stoppedAt!)).toBe('10:00');
      expect(board.rows.some((r) => r.membershipId === goneLongAgo.id)).toBe(false);

      const before = await getBoard(db, viewerFor(ids.owner), { day: '2026-11-04', now: NOW });
      expect(before.rows.some((r) => r.membershipId === gone.id)).toBe(false);
      expect(rowOf(before, goneLongAgo.id).status).toBe('stopped');
    });
  });

  describe('segments', () => {
    it('a block is idle only when more than half of it is idle; touching entries merge', async () => {
      const company = await insertCompany(db, { timezone: TZ });
      const owner = await addPerson(company.id, { name: 'Owner', role: 'owner' });
      const [project] = await db
        .insert(projects)
        .values({ companyId: company.id, name: 'P' })
        .returning();
      const ids = { companyId: company.id, projectId: project!.id };
      // Two back-to-back entries: 09:00–09:20 and 09:20–09:40 (UTC), then one from 10:00 running.
      const e1 = await addEntry(ids, owner.id, '2026-11-05T09:00:00Z', '2026-11-05T09:20:00Z');
      const e2 = await addEntry(ids, owner.id, '2026-11-05T09:20:00Z', '2026-11-05T09:40:00Z');
      await addEntry(ids, owner.id, '2026-11-05T10:00:00Z', null);
      const block = (entryId: string, start: string, idle: number, active = 0) => ({
        companyId: company.id,
        membershipId: owner.id,
        timeEntryId: entryId,
        blockStart: new Date(start),
        workDay: DAY,
        trackedSeconds: 600,
        activeSeconds: active,
        keyboardSeconds: 0,
        mouseSeconds: 0,
        idleSeconds: idle,
      });
      await db.insert(activityBlocks).values([
        block(e1, '2026-11-05T09:00:00Z', 301), // more than half idle: idle
        block(e1, '2026-11-05T09:10:00Z', 300, 300), // exactly half: work
        block(e2, '2026-11-05T09:20:00Z', 0, 600),
        // 09:30 has no block yet: still worked time of the entry
      ]);

      const now = new Date('2026-11-05T10:05:00Z');
      const board = await getBoard(db, viewerFor(owner), { now });
      const row = board.rows[0]!;
      expect(row.segments).toEqual([
        { start: '2026-11-05T09:00:00.000Z', end: '2026-11-05T09:10:00.000Z', kind: 'idle' },
        // e1's last block, e2 and e2's not-yet-uploaded slot: one stretch of work
        { start: '2026-11-05T09:10:00.000Z', end: '2026-11-05T09:40:00.000Z', kind: 'work' },
        // the gap stays a gap; the running entry ends at now
        { start: '2026-11-05T10:00:00.000Z', end: '2026-11-05T10:05:00.000Z', kind: 'work' },
      ]);
      expect(row.workedSeconds).toBe(45 * 60);
      // activity is measured over the blocks' tracked time, which the row now carries
      expect(row.trackedSeconds).toBe(1800);
      expect(row.activity).toBeCloseTo(900 / 1800, 10);
      expect(row.status).toBe('working');
    });

    it('board marks manual entries as manual segments', async () => {
      const company = await insertCompany(db, { timezone: TZ });
      const owner = await addPerson(company.id, { name: 'Owner', role: 'owner' });
      const [project] = await db
        .insert(projects)
        .values({ companyId: company.id, name: 'P' })
        .returning();
      const ids = { companyId: company.id, projectId: project!.id };
      // Time added by hand, 08:30–09:00 (UTC), then tracked time right after it, 09:00–09:20.
      const manual = randomUUID();
      await db.insert(timeEntries).values({
        id: manual,
        companyId: company.id,
        membershipId: owner.id,
        projectId: project!.id,
        startedAt: new Date('2026-11-05T08:30:00Z'),
        endedAt: new Date('2026-11-05T09:00:00Z'),
        source: 'manual',
        workDay: DAY,
      });
      const tracked = await addEntry(ids, owner.id, '2026-11-05T09:00:00Z', '2026-11-05T09:20:00Z');
      await db.insert(activityBlocks).values({
        companyId: company.id,
        membershipId: owner.id,
        timeEntryId: tracked,
        blockStart: new Date('2026-11-05T09:10:00Z'),
        workDay: DAY,
        trackedSeconds: 600,
        activeSeconds: 0,
        keyboardSeconds: 0,
        mouseSeconds: 0,
        idleSeconds: 600,
      });

      const board = await getBoard(db, viewerFor(owner), { now: new Date('2026-11-05T10:00:00Z') });
      const row = board.rows[0]!;
      expect(row.segments[0]!.kind).toBe('manual');
      // the manual stretch stays apart from the tracked one it touches, which still has its idle
      expect(row.segments).toEqual([
        { start: '2026-11-05T08:30:00.000Z', end: '2026-11-05T09:00:00.000Z', kind: 'manual' },
        { start: '2026-11-05T09:00:00.000Z', end: '2026-11-05T09:10:00.000Z', kind: 'work' },
        { start: '2026-11-05T09:10:00.000Z', end: '2026-11-05T09:20:00.000Z', kind: 'idle' },
      ]);
      // manual time is worked time, as before, but no activity was measured over it
      expect(row.workedSeconds).toBe(50 * 60);
      expect(row.trackedSeconds).toBe(600);
      expect(row.activity).toBe(0);
      expect(row.status).toBe('stopped');
    });
  });

  describe('to-do list', () => {
    it('is capped, late first by expected start, then the lowest activity', async () => {
      const company = await insertCompany(db, { timezone: TZ });
      await db.insert(schedules).values({
        companyId: company.id,
        scope: 'company',
        weekdays: [1, 2, 3, 4, 5],
        startMinute: 9 * 60,
        endMinute: 18 * 60,
      });
      const owner = await addPerson(company.id, { name: 'Owner', role: 'owner' });
      await addMemberSchedule(company.id, owner.id, { weekdays: [6], startMinute: 0, endMinute: 60 });
      const [project] = await db
        .insert(projects)
        .values({ companyId: company.id, name: 'P' })
        .returning();
      const ids = { companyId: company.id, projectId: project!.id };
      // Four late people, one of them due at 08:00 instead of 09:00.
      const late = [];
      for (const name of ['Dora', 'Bea', 'Cyril', 'Ali']) {
        late.push(await addPerson(company.id, { name }));
      }
      await addMemberSchedule(company.id, late[0]!.id, {
        weekdays: [1, 2, 3, 4, 5],
        startMinute: 8 * 60,
        endMinute: 17 * 60,
      });
      // Two slow people working since 11:30 local, at 30 % and 10 %.
      const slow: Array<[string, number]> = [
        ['Slow Thirty', 180],
        ['Slow Ten', 60],
      ];
      const slowIds = [];
      for (const [name, active] of slow) {
        const m = await addPerson(company.id, { name });
        slowIds.push(m.id);
        const entry = await addEntry(ids, m.id, '2026-11-05T10:30:00Z', null);
        const blocks = [];
        for (let t = Date.parse('2026-11-05T10:30:00Z'); t < NOW.getTime() - 10 * MIN; t += 10 * MIN) {
          blocks.push({
            companyId: company.id,
            membershipId: m.id,
            timeEntryId: entry,
            blockStart: new Date(t),
            workDay: DAY,
            trackedSeconds: 600,
            activeSeconds: active,
            keyboardSeconds: 0,
            mouseSeconds: 0,
            idleSeconds: 0,
          });
        }
        await db.insert(activityBlocks).values(blocks);
      }

      const board = await getBoard(db, viewerFor(owner), { now: NOW });
      expect(TODO_LIMIT).toBe(5);
      expect(board.todo).toHaveLength(TODO_LIMIT);
      expect(board.todo.map((t) => [t.kind, t.name])).toEqual([
        ['late', 'Dora'], // due at 08:00
        ['late', 'Ali'],
        ['late', 'Bea'],
        ['late', 'Cyril'],
        ['low_activity', 'Slow Ten'],
      ]);
      const item = board.todo[4]!;
      if (item.kind !== 'low_activity') throw new Error('unreachable');
      expect(item.activity).toBeCloseTo(0.1, 10);
      expect(item.sinceMinutes).toBe(LOW_ACTIVITY_WINDOW_MINUTES);
      // Slow Thirty didn't fit: the page says "and 1 more".
      expect(board.todoTotal).toBe(6);

      // An admin due at 07:00 who hasn't clocked in either is never listed to themselves, and
      // is dropped before the cap, so the same five still fit.
      const admin = await addPerson(company.id, { name: 'Aaron Admin', role: 'admin' });
      await addMemberSchedule(company.id, admin.id, {
        weekdays: [1, 2, 3, 4, 5],
        startMinute: 7 * 60,
        endMinute: 16 * 60,
      });
      const own = await getBoard(db, viewerFor(admin), { now: NOW });
      expect(own.todo.map((t) => t.name)).toEqual(['Dora', 'Ali', 'Bea', 'Cyril', 'Slow Ten']);
      expect(own.todoTotal).toBe(6);
      // The owner sees the admin first, and one more item left over.
      const owners = await getBoard(db, viewerFor(owner), { now: NOW });
      expect(owners.todo[0]).toMatchObject({ kind: 'late', membershipId: admin.id });
      expect(owners.todoTotal).toBe(7);
    });

    it('needs an hour of tracked time in the window', async () => {
      const company = await insertCompany(db, { timezone: TZ });
      const owner = await addPerson(company.id, { name: 'Owner', role: 'owner' });
      // Not the viewer: nobody gets a To-do about themselves.
      const slow = await addPerson(company.id, { name: 'Sam Slow' });
      const [project] = await db
        .insert(projects)
        .values({ companyId: company.id, name: 'P' })
        .returning();
      const ids = { companyId: company.id, projectId: project!.id };
      // 50 minutes of 0 % activity: not enough to judge.
      const entry = await addEntry(ids, slow.id, '2026-11-05T12:40:00Z', null);
      const blocks = [];
      for (let i = 0; i < 5; i++) {
        blocks.push({
          companyId: company.id,
          membershipId: slow.id,
          timeEntryId: entry,
          blockStart: new Date(Date.parse('2026-11-05T12:40:00Z') + i * 10 * MIN),
          workDay: DAY,
          trackedSeconds: 600,
          activeSeconds: 0,
          keyboardSeconds: 0,
          mouseSeconds: 0,
          idleSeconds: 0,
        });
      }
      await db.insert(activityBlocks).values(blocks);
      const board = await getBoard(db, viewerFor(owner), { now: NOW });
      expect(rowOf(board, slow.id).activity).toBe(0);
      expect(board.todo).toEqual([]);

      // One more block makes it an hour: now it is due, measured over the 52 minutes tracked.
      await db.insert(activityBlocks).values({
        ...blocks[0]!,
        blockStart: new Date('2026-11-05T13:30:00Z'),
      });
      const after = await getBoard(db, viewerFor(owner), { now: NOW });
      expect(after.todo).toMatchObject([{ kind: 'low_activity', activity: 0, sinceMinutes: 52 }]);
    });
  });

  describe('queries', () => {
    /** A company of `n` people in one team, each with an entry, two blocks and a screenshot. */
    async function company(n: number) {
      const c = await insertCompany(db, { timezone: TZ });
      await db.insert(schedules).values({
        companyId: c.id,
        scope: 'company',
        weekdays: [1, 2, 3, 4, 5],
        startMinute: 540,
        endMinute: 1080,
      });
      const team = await insertTeam(db, c.id, 'Support');
      await db.insert(schedules).values({
        companyId: c.id,
        scope: 'team',
        teamId: team.id,
        weekdays: [1, 2, 3, 4, 5],
        startMinute: 480,
        endMinute: 1020,
      });
      const owner = await addPerson(c.id, { name: 'Owner', role: 'owner' });
      const manager = await addPerson(c.id, { name: 'Manager', role: 'manager' });
      await addTeamManager(db, team, manager.id);
      const [project] = await db.insert(projects).values({ companyId: c.id, name: 'P' }).returning();
      const people = await db
        .insert(users)
        .values(
          Array.from({ length: n }, (_, i) => ({
            email: `p${i}.${c.id}@example.com`,
            passwordHash: 'x',
            name: `Person ${String(i).padStart(3, '0')}`,
          })),
        )
        .returning();
      const members = await db
        .insert(memberships)
        .values(people.map((u) => ({ companyId: c.id, userId: u.id, role: 'employee' as const })))
        .returning();
      await db
        .insert(teamMembers)
        .values(members.map((m) => ({ teamId: team.id, membershipId: m.id, companyId: c.id })));
      await db.insert(schedules).values(
        members
          .filter((_, i) => i % 2 === 0)
          .map((m) => ({
            companyId: c.id,
            scope: 'member' as const,
            membershipId: m.id,
            weekdays: [1, 2, 3, 4, 5] as Schedule['weekdays'],
            startMinute: 600,
            endMinute: 1140,
          })),
      );
      const entries = await db
        .insert(timeEntries)
        .values(
          members.map((m, i) => ({
            companyId: c.id,
            membershipId: m.id,
            projectId: project!.id,
            startedAt: new Date('2026-11-05T08:00:00Z'),
            endedAt: i % 3 === 0 ? null : new Date('2026-11-05T08:20:00Z'),
            source: 'desktop' as const,
            workDay: DAY,
          })),
        )
        .returning();
      await db.insert(activityBlocks).values(
        entries.flatMap((e) =>
          ['2026-11-05T08:00:00Z', '2026-11-05T08:10:00Z'].map((start, k) => ({
            companyId: c.id,
            membershipId: e.membershipId,
            timeEntryId: e.id,
            blockStart: new Date(start),
            workDay: DAY,
            trackedSeconds: 600,
            activeSeconds: 400,
            keyboardSeconds: 100,
            mouseSeconds: 300,
            idleSeconds: k * 400,
          })),
        ),
      );
      await db.insert(screenshots).values(
        entries.map((e) => ({
          companyId: c.id,
          membershipId: e.membershipId,
          blockStart: new Date('2026-11-05T08:00:00Z'),
          takenAt: new Date('2026-11-05T08:04:00Z'),
          storageKey: 'k',
          thumbKey: 't',
        })),
      );
      return { owner, manager, members };
    }

    it('a fixed number of queries whatever the number of people', async () => {
      const small = await company(5);
      const large = await company(200);
      const counts: Record<string, number> = {};
      for (const [label, c, n] of [
        ['small', small, 5],
        ['large', large, 200],
      ] as const) {
        for (const role of ['owner', 'manager'] as const) {
          const { result, queries } = await countQueries(db, () =>
            getBoard(db, viewerFor(c[role]), { now: NOW }),
          );
          // The people, plus the owner always, the manager always (own row).
          expect(result.rows).toHaveLength(role === 'owner' ? n + 2 : n + 1);
          counts[`${label}:${role}`] = queries;
        }
      }
      expect(counts['large:owner']).toBe(counts['small:owner']);
      expect(counts['large:manager']).toBe(counts['small:manager']);
      expect(Math.max(...Object.values(counts))).toBeLessThanOrEqual(8);

      const board = await getBoard(db, viewerFor(large.owner), { now: NOW });
      const first = rowOf(board, large.members[0]!.id);
      expect(first.status).toBe('working');
      expect(first.screenshotTimes).toEqual(['2026-11-05T08:04:00.000Z']);
      expect(first.segments.map((s) => s.kind)).toEqual(['work', 'idle', 'work']);
      expect(local(first.expectedStart!)).toBe('10:00'); // member schedule beats the team's
      expect(local(rowOf(board, large.members[1]!.id).expectedStart!)).toBe('08:00'); // team's
      expect(local(rowOf(board, large.owner.id).expectedStart!)).toBe('09:00'); // company's
    });
  });
});
