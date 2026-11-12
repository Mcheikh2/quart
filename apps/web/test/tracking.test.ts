import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlockUpload, EntryUpsert, Schedule } from '@quart/shared';
import { setClerkForTests } from '@/server/auth/clerk';
import { createFakeClerk, type FakeClerk } from '@/server/auth/clerk-fake';
import { viewerFromToken } from '@/server/auth/viewer';
import { closeDb, type Db } from '@/server/db/client';
import {
  activityBlocks,
  appUsage,
  companies,
  memberships,
  presence,
  projects,
  schedules,
  sessions,
  tasks,
  timeEntries,
  users,
} from '@/server/db/schema';
import { listProjectsForTracking } from '@/server/projects';
import { setCompanyStatus } from '@/server/company-lifecycle';
import {
  deviceExchange,
  frozenAllows,
  getEntry,
  getMe,
  getRunningEntry,
  heartbeat,
  issueDeviceKey,
  recordBlocks,
  reduceToHost,
  upsertEntry,
} from '@/server/tracking';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';

const NOW = new Date('2026-11-05T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;

async function expectCode(p: Promise<unknown>, code: string, status: number) {
  await expect(p).rejects.toMatchObject({ code, status });
}

describe('tracking', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  async function addProject(companyId: string, name = 'Website') {
    const [project] = await db.insert(projects).values({ companyId, name }).returning();
    const [task] = await db
      .insert(tasks)
      .values({ companyId, projectId: project!.id, name: 'Design' })
      .returning();
    return { project: project!, task: task! };
  }

  async function addSchedule(
    companyId: string,
    target: { scope: 'company' } | { scope: 'member'; membershipId: string },
    s: Schedule,
  ) {
    await db.insert(schedules).values({ companyId, ...target, ...s });
  }

  /** Company in Tunis, one employee with a viewer, one project with one task. */
  async function world() {
    const company = await insertCompany(db, { timezone: 'Africa/Tunis' });
    const user = await insertUser(db, { name: 'Sara', locale: 'fr' });
    const membership = await insertMembership(db, company.id, user.id, 'employee');
    const viewer = viewerFor(membership);
    const { project, task } = await addProject(company.id);
    const entry = (over: Partial<EntryUpsert> = {}): EntryUpsert => ({
      projectId: project.id,
      taskId: task.id,
      startedAt: '2026-11-05T08:00:00Z',
      endedAt: null,
      source: 'desktop',
      ...over,
    });
    return { company, user, membership, viewer, project, task, entry };
  }

  async function colleague(companyId: string) {
    const m = await insertMembership(db, companyId, (await insertUser(db)).id, 'employee');
    return viewerFor(m);
  }

  const entryRow = async (id: string) =>
    (await db.select().from(timeEntries).where(eq(timeEntries.id, id)))[0];

  describe('upsertEntry', () => {
    it('starts and stops an entry', async () => {
      const { company, viewer, project, task, entry } = await world();
      await addSchedule(company.id, { scope: 'company' }, {
        weekdays: [1, 2, 3, 4, 5],
        startMinute: 540,
        endMinute: 1080,
      });
      const id = randomUUID();
      // 09:00 in Tunis
      const started = await upsertEntry(db, viewer, id, entry(), NOW);
      expect(started).toEqual({
        id,
        projectId: project.id,
        taskId: task.id,
        startedAt: '2026-11-05T08:00:00.000Z',
        endedAt: null,
        source: 'desktop',
        workDay: '2026-11-05',
      });
      expect(await getRunningEntry(db, viewer)).toEqual(started);

      const stopped = await upsertEntry(
        db,
        viewer,
        id,
        entry({ endedAt: '2026-11-05T11:30:00Z' }),
        NOW,
      );
      expect(stopped).toEqual({ ...started, endedAt: '2026-11-05T11:30:00.000Z' });
      expect(await getRunningEntry(db, viewer)).toBeNull();
      expect(await db.select().from(timeEntries)).toHaveLength(1);
    });

    it('night shift entry gets start day', async () => {
      const { company, membership, viewer, entry } = await world();
      await addSchedule(
        company.id,
        { scope: 'member', membershipId: membership.id },
        { weekdays: [1, 2, 3, 4, 5, 6, 7], startMinute: 22 * 60, endMinute: 6 * 60 },
      );
      const dto = await upsertEntry(
        db,
        viewer,
        randomUUID(),
        entry({ startedAt: '2026-11-06T00:30:00Z' }),
        new Date('2026-11-06T01:00:00Z'),
      );
      expect(dto.workDay).toBe('2026-11-05');
    });

    it('uses the member time zone override for the work day', async () => {
      const { company, entry } = await world();
      const user = await insertUser(db, { timezone: 'America/Montreal' });
      const v = viewerFor(await insertMembership(db, company.id, user.id), {
        timezone: 'America/Montreal',
      });
      // 01:30 in Tunis on the 6th, 19:30 in Montreal on the 5th
      const dto = await upsertEntry(
        db,
        v,
        randomUUID(),
        entry({ startedAt: '2026-11-06T00:30:00Z' }),
        new Date('2026-11-06T01:00:00Z'),
      );
      expect(dto.workDay).toBe('2026-11-05');
    });

    it('starting a new timer closes the running one', async () => {
      const { viewer, entry } = await world();
      const a = randomUUID();
      const b = randomUUID();
      await upsertEntry(db, viewer, a, entry(), NOW);
      const started = await upsertEntry(
        db,
        viewer,
        b,
        entry({ startedAt: '2026-11-05T09:30:00Z', source: 'extension' }),
        NOW,
      );
      expect((await entryRow(a))!.endedAt).toEqual(new Date('2026-11-05T09:30:00Z'));
      expect(await getRunningEntry(db, viewer)).toEqual(started);
    });

    it('does not close a running timer that started later than the new one', async () => {
      const { viewer, entry } = await world();
      const a = randomUUID();
      await upsertEntry(db, viewer, a, entry({ startedAt: '2026-11-05T09:00:00Z' }), NOW);
      // Closing `a` at max(a.start, new.start) would leave it with no duration.
      for (const startedAt of ['2026-11-05T08:30:00Z', '2026-11-05T09:00:00Z']) {
        await expectCode(upsertEntry(db, viewer, randomUUID(), entry({ startedAt }), NOW), 'overlap', 409);
      }
      expect((await entryRow(a))!.endedAt).toBeNull();
      expect(await db.select().from(timeEntries)).toHaveLength(1);
    });

    it('another member starting a timer does not touch mine', async () => {
      const { company, viewer, entry } = await world();
      const other = await colleague(company.id);
      const a = randomUUID();
      await upsertEntry(db, viewer, a, entry(), NOW);
      await upsertEntry(db, other, randomUUID(), entry({ startedAt: '2026-11-05T09:00:00Z' }), NOW);
      expect((await entryRow(a))!.endedAt).toBeNull();
    });

    it('rejects future entries', async () => {
      const { viewer, entry } = await world();
      const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt: at(10 * MIN) }), NOW),
        'validation',
        422,
      );
      // ends in the future
      await expectCode(
        upsertEntry(
          db,
          viewer,
          randomUUID(),
          entry({ startedAt: at(-HOUR), endedAt: at(10 * MIN) }),
          NOW,
        ),
        'validation',
        422,
      );
      // up to 5 minutes of clock skew is tolerated
      const dto = await upsertEntry(db, viewer, randomUUID(), entry({ startedAt: at(5 * MIN) }), NOW);
      expect(dto.startedAt).toBe(at(5 * MIN));
    });

    it('rejects empty, backwards and over-24-hour spans', async () => {
      const { viewer, entry } = await world();
      const span = (startedAt: string, endedAt: string) =>
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt, endedAt }), NOW);
      await expectCode(span('2026-11-04T10:00:00Z', '2026-11-04T10:00:00Z'), 'validation', 422);
      await expectCode(span('2026-11-04T10:00:00Z', '2026-11-04T09:00:00Z'), 'validation', 422);
      await expectCode(span('2026-11-03T10:00:00Z', '2026-11-04T10:00:01Z'), 'validation', 422);
      await span('2026-11-03T10:00:00Z', '2026-11-04T10:00:00Z'); // exactly 24 h is allowed
    });

    it('rejects overlap', async () => {
      const { viewer, entry } = await world();
      await upsertEntry(
        db,
        viewer,
        randomUUID(),
        entry({ startedAt: '2026-11-05T09:00:00Z', endedAt: '2026-11-05T10:00:00Z' }),
        NOW,
      );
      await expectCode(
        upsertEntry(
          db,
          viewer,
          randomUUID(),
          entry({ startedAt: '2026-11-05T09:30:00Z', endedAt: '2026-11-05T10:30:00Z' }),
          NOW,
        ),
        'overlap',
        409,
      );
      // a running timer started inside a closed entry overlaps it too
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt: '2026-11-05T09:30:00Z' }), NOW),
        'overlap',
        409,
      );
      // touching is fine
      await upsertEntry(
        db,
        viewer,
        randomUUID(),
        entry({ startedAt: '2026-11-05T10:00:00Z', endedAt: '2026-11-05T11:00:00Z' }),
        NOW,
      );
      await upsertEntry(db, viewer, randomUUID(), entry({ startedAt: '2026-11-05T11:00:00Z' }), NOW);
      expect(await db.select().from(timeEntries)).toHaveLength(3);
    });

    it("another member's entries never overlap mine", async () => {
      const { company, viewer, entry } = await world();
      const other = await colleague(company.id);
      const span = { startedAt: '2026-11-05T09:00:00Z', endedAt: '2026-11-05T10:00:00Z' };
      await upsertEntry(db, other, randomUUID(), entry(span), NOW);
      await upsertEntry(db, viewer, randomUUID(), entry(span), NOW);
    });

    it('idempotent upsert', async () => {
      const { viewer, entry } = await world();
      const id = randomUUID();
      const first = await upsertEntry(db, viewer, id, entry(), NOW);
      const again = await upsertEntry(db, viewer, id, entry(), new Date(NOW.getTime() + MIN));
      expect(again).toEqual(first);
      const stop = entry({ endedAt: '2026-11-05T09:00:00Z' });
      const stopped = await upsertEntry(db, viewer, id, stop, NOW);
      expect(await upsertEntry(db, viewer, id, stop, NOW)).toEqual(stopped);
      // the same instant in another offset is the same payload
      expect(
        await upsertEntry(
          db,
          viewer,
          id,
          entry({ startedAt: '2026-11-05T09:00:00+01:00', endedAt: '2026-11-05T10:00:00+01:00' }),
          NOW,
        ),
      ).toEqual(stopped);
      expect(await db.select().from(timeEntries)).toHaveLength(1);
    });

    it('read-only company cannot track', async () => {
      const { viewer, entry } = await world();
      for (const companyStatus of ['read_only', 'suspended'] as const) {
        await expectCode(
          upsertEntry(db, { ...viewer, companyStatus }, randomUUID(), entry(), NOW),
          'company_read_only',
          403,
        );
      }
      expect(await db.select().from(timeEntries)).toHaveLength(0);
      // an active company tracks, on any plan: the trial is a plan now, not a status
      await upsertEntry(db, { ...viewer, companyStatus: 'active' }, randomUUID(), entry(), NOW);
    });

    it('a read-only or suspended company can still stop a running timer, and only that', async () => {
      for (const companyStatus of ['read_only', 'suspended'] as const) {
        const { viewer, entry, company } = await world();
        const id = randomUUID();
        await upsertEntry(db, viewer, id, entry(), NOW); // running since 08:00
        const frozen = { ...viewer, companyStatus };
        const refused = (p: Promise<unknown>) => expectCode(p, 'company_read_only', 403);
        // no new timer, no new closed entry, no retry of the start, no project switch
        await refused(upsertEntry(db, frozen, randomUUID(), entry({ startedAt: '2026-11-05T11:00:00Z' }), NOW));
        await refused(
          upsertEntry(db, frozen, randomUUID(), entry({ startedAt: '2026-11-04T08:00:00Z', endedAt: '2026-11-04T09:00:00Z' }), NOW),
        );
        await refused(upsertEntry(db, frozen, id, entry(), NOW));
        const { project: other } = await addProject(company.id, 'Other');
        await refused(upsertEntry(db, frozen, id, entry({ projectId: other.id, taskId: null }), NOW));
        await refused(
          upsertEntry(db, frozen, id, entry({ projectId: other.id, taskId: null, endedAt: NOW.toISOString() }), NOW),
        );
        expect((await getRunningEntry(db, viewer))!.id).toBe(id);

        // stopping it works, and so does a retry of the stop
        const stop = entry({ endedAt: NOW.toISOString() });
        const stopped = await upsertEntry(db, frozen, id, stop, NOW);
        expect(stopped).toMatchObject({ id, endedAt: NOW.toISOString() });
        expect(await upsertEntry(db, frozen, id, stop, new Date(NOW.getTime() + MIN))).toEqual(stopped);
        expect(await getRunningEntry(db, viewer)).toBeNull();
      }
    });

    it("an id that belongs to another membership is not_found", async () => {
      const { company, viewer, entry } = await world();
      const other = await colleague(company.id);
      const id = randomUUID();
      await upsertEntry(db, other, id, entry(), NOW);
      await expectCode(
        upsertEntry(db, viewer, id, entry({ endedAt: '2026-11-05T09:00:00Z' }), NOW),
        'not_found',
        404,
      );
      expect((await entryRow(id))!.membershipId).toBe(other.membershipId);
      expect((await entryRow(id))!.endedAt).toBeNull();
      // nothing of mine was written either
      expect(await getRunningEntry(db, viewer)).toBeNull();

      // and from another company
      const elsewhere = await insertCompany(db);
      const stranger = await colleague(elsewhere.id);
      const { project } = await addProject(elsewhere.id);
      await expectCode(
        upsertEntry(db, stranger, id, entry({ projectId: project.id, taskId: null }), NOW),
        'not_found',
        404,
      );
    });

    it('project and task must be active, in my company, and belong together', async () => {
      const { company, viewer, project, entry } = await world();
      const put = (over: Partial<EntryUpsert>) =>
        upsertEntry(db, viewer, randomUUID(), entry(over), NOW);

      const elsewhere = await addProject((await insertCompany(db)).id);
      await expectCode(put({ projectId: elsewhere.project.id, taskId: null }), 'not_found', 404);
      await expectCode(put({ taskId: elsewhere.task.id }), 'not_found', 404);
      await expectCode(put({ projectId: randomUUID(), taskId: null }), 'not_found', 404);
      await expectCode(put({ taskId: randomUUID() }), 'not_found', 404);

      // a task of another project of the same company
      const second = await addProject(company.id, 'Mobile');
      await expectCode(put({ projectId: project.id, taskId: second.task.id }), 'not_found', 404);

      // archived task, archived project
      await db.update(tasks).set({ archivedAt: NOW }).where(eq(tasks.id, second.task.id));
      await expectCode(put({ projectId: second.project.id, taskId: second.task.id }), 'not_found', 404);
      await db.update(projects).set({ archivedAt: NOW }).where(eq(projects.id, second.project.id));
      await expectCode(put({ projectId: second.project.id, taskId: null }), 'not_found', 404);

      expect(await db.select().from(timeEntries)).toHaveLength(0);
      // no task is fine
      await put({ taskId: null });
    });

    it('a running timer can still be stopped after its project is archived', async () => {
      const { viewer, project, task, entry } = await world();
      const id = randomUUID();
      await upsertEntry(db, viewer, id, entry(), NOW);
      await db.update(tasks).set({ archivedAt: NOW }).where(eq(tasks.id, task.id));
      await db.update(projects).set({ archivedAt: NOW }).where(eq(projects.id, project.id));
      const stopped = await upsertEntry(db, viewer, id, entry({ endedAt: '2026-11-05T09:00:00Z' }), NOW);
      expect(stopped.endedAt).toBe('2026-11-05T09:00:00.000Z');
      // but a new timer cannot start on it
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt: '2026-11-05T10:00:00Z' }), NOW),
        'not_found',
        404,
      );
    });

    it('manual time cannot be created through the device API', async () => {
      const { viewer, entry } = await world();
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ source: 'manual', endedAt: '2026-11-05T09:00:00Z' }), NOW),
        'validation',
        422,
      );
    });

    it('rejects malformed input', async () => {
      const { viewer, entry } = await world();
      await expectCode(upsertEntry(db, viewer, 'not-a-uuid', entry(), NOW), 'validation', 422);
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt: 'soon' }), NOW),
        'validation',
        422,
      );
    });
  });

  /* ---------- running overlap, entry state machine, 24 h clamp ---------- */

  /** Pairs of my closed entries that overlap (should always be empty). */
  async function closedOverlaps(membershipId: string) {
    const rows = (await db.select().from(timeEntries).where(eq(timeEntries.membershipId, membershipId)))
      .filter((r) => r.endedAt !== null);
    const out: Array<[string, string]> = [];
    for (const a of rows) {
      for (const b of rows) {
        if (a.id < b.id && a.startedAt < b.endedAt! && b.startedAt < a.endedAt!) out.push([a.id, b.id]);
      }
    }
    return out;
  }

  describe('closed input over the running entry', () => {
    it('closed input over my running entry → 409', async () => {
      const { viewer, entry } = await world();
      const r = randomUUID();
      await upsertEntry(db, viewer, r, entry({ startedAt: '2026-11-05T09:00:00Z' }), NOW);
      const closed = (startedAt: string, endedAt: string) =>
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt, endedAt }), NOW);
      await expectCode(closed('2026-11-05T10:00:00Z', '2026-11-05T11:00:00Z'), 'overlap', 409);
      await expectCode(closed('2026-11-05T08:00:00Z', '2026-11-05T09:30:00Z'), 'overlap', 409);
      // after now but inside the clock-skew margin: the running entry will run past it
      await expectCode(closed('2026-11-05T12:01:00Z', '2026-11-05T12:04:00Z'), 'overlap', 409);
      // ending as the running entry starts is fine
      await closed('2026-11-05T08:00:00Z', '2026-11-05T09:00:00Z');
      expect((await entryRow(r))!.endedAt).toBeNull();
    });

    it('the running entry can still be stopped afterwards', async () => {
      const { viewer, entry } = await world();
      const r = randomUUID();
      await upsertEntry(db, viewer, r, entry({ startedAt: '2026-11-05T09:00:00Z' }), NOW);
      await expectCode(
        upsertEntry(
          db,
          viewer,
          randomUUID(),
          entry({ startedAt: '2026-11-05T10:00:00Z', endedAt: '2026-11-05T11:00:00Z' }),
          NOW,
        ),
        'overlap',
        409,
      );
      const stopped = await upsertEntry(
        db,
        viewer,
        r,
        entry({ startedAt: '2026-11-05T09:00:00Z', endedAt: '2026-11-05T11:30:00Z' }),
        NOW,
      );
      expect(stopped.endedAt).toBe('2026-11-05T11:30:00.000Z');
    });

    it('closing the running entry on start never creates an overlap', async () => {
      const { viewer, entry, membership } = await world();
      const r = randomUUID();
      await upsertEntry(db, viewer, r, entry({ startedAt: '2026-11-05T09:00:00Z' }), NOW);
      await upsertEntry(
        db,
        viewer,
        randomUUID(),
        entry({ startedAt: '2026-11-05T07:00:00Z', endedAt: '2026-11-05T08:00:00Z' }),
        NOW,
      );
      await expect(
        upsertEntry(
          db,
          viewer,
          randomUUID(),
          entry({ startedAt: '2026-11-05T10:00:00Z', endedAt: '2026-11-05T11:00:00Z' }),
          NOW,
        ),
      ).rejects.toMatchObject({ code: 'overlap' });
      const s = randomUUID();
      await upsertEntry(db, viewer, s, entry({ startedAt: '2026-11-05T11:00:00Z' }), NOW);
      expect((await entryRow(r))!.endedAt).toEqual(new Date('2026-11-05T11:00:00Z'));
      expect(await closedOverlaps(membership.id)).toEqual([]);
      expect((await getRunningEntry(db, viewer))!.id).toBe(s);
    });

    it('neither close path closes the running entry over an entry written elsewhere', async () => {
      // e.g. time approved on the web inside the running span; the device API can't create one
      const { viewer, project, entry, membership } = await world();
      const r = randomUUID();
      const start = entry({ startedAt: '2026-11-05T09:00:00Z' });
      await upsertEntry(db, viewer, r, start, NOW);
      await db.insert(timeEntries).values({
        companyId: viewer.companyId,
        membershipId: viewer.membershipId,
        projectId: project.id,
        startedAt: new Date('2026-11-05T10:00:00Z'),
        endedAt: new Date('2026-11-05T10:30:00Z'),
        source: 'manual',
        workDay: '2026-11-05',
      });
      await expectCode(
        upsertEntry(db, viewer, r, { ...start, endedAt: '2026-11-05T11:00:00Z' }, NOW),
        'overlap',
        409,
      );
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt: '2026-11-05T11:00:00Z' }), NOW),
        'overlap',
        409,
      );
      expect((await entryRow(r))!.endedAt).toBeNull();
      expect(await db.select().from(timeEntries)).toHaveLength(2);
      expect(await closedOverlaps(membership.id)).toEqual([]);
    });
  });

  describe('entry state machine', () => {
    it('a stale start after its stop does not reopen the entry', async () => {
      const { viewer, entry } = await world();
      const a = randomUUID();
      const start = entry({ startedAt: '2026-11-05T08:00:00Z' });
      await upsertEntry(db, viewer, a, start, NOW);
      const stopped = await upsertEntry(db, viewer, a, { ...start, endedAt: '2026-11-05T09:00:00Z' }, NOW);
      const b = randomUUID();
      await upsertEntry(db, viewer, b, entry({ startedAt: '2026-11-05T10:00:00Z' }), NOW);
      const before = await db.select().from(timeEntries).orderBy(timeEntries.startedAt);

      expect(await upsertEntry(db, viewer, a, start, NOW)).toEqual(stopped);
      expect(await db.select().from(timeEntries).orderBy(timeEntries.startedAt)).toEqual(before);
      expect((await getRunningEntry(db, viewer))!.id).toBe(b);
    });

    it('a stale start is still a retry when the project changed while it ran', async () => {
      const { company, viewer, entry } = await world();
      const other = await addProject(company.id, 'Mobile');
      const a = randomUUID();
      const start = entry({ startedAt: '2026-11-05T08:00:00Z' });
      const switched = { ...start, projectId: other.project.id, taskId: other.task.id };
      await upsertEntry(db, viewer, a, start, NOW);
      await upsertEntry(db, viewer, a, switched, NOW);
      const stopped = await upsertEntry(db, viewer, a, { ...switched, endedAt: '2026-11-05T09:00:00Z' }, NOW);
      const before = await entryRow(a);
      expect(await upsertEntry(db, viewer, a, start, NOW)).toEqual(stopped);
      expect(await entryRow(a)).toEqual(before);
    });

    it('editing a closed entry → 409 entry_closed', async () => {
      const { company, viewer, entry } = await world();
      const other = await addProject(company.id, 'Mobile');
      const a = randomUUID();
      const span = { startedAt: '2026-11-05T08:00:00Z', endedAt: '2026-11-05T09:00:00Z' };
      const stored = await upsertEntry(db, viewer, a, entry(span), NOW);
      const before = await entryRow(a);
      for (const over of [
        { endedAt: '2026-11-05T09:30:00Z' },
        { endedAt: '2026-11-05T08:30:00Z' },
        { startedAt: '2026-11-05T07:00:00Z' },
        // a start that can't be a retry: another start time or source than the stored one
        { startedAt: '2026-11-05T07:00:00Z', endedAt: null },
        { source: 'extension' as const, endedAt: null },
        { projectId: other.project.id, taskId: null },
        { taskId: null },
        { source: 'extension' as const },
      ]) {
        await expectCode(upsertEntry(db, viewer, a, entry({ ...span, ...over }), NOW), 'entry_closed', 409);
      }
      expect(await entryRow(a)).toEqual(before);
      // the identical closed payload is still an idempotent 200
      expect(await upsertEntry(db, viewer, a, entry(span), NOW)).toEqual(stored);
    });

    describe('an entry the server closed (another device started, or the company status)', () => {
      /** The laptop's entry runs from 08:00; the office PC starts one at 10:00, closing it. */
      async function takenOver() {
        const w = await world();
        const laptop = randomUUID();
        const start = w.entry({ startedAt: '2026-11-05T08:00:00Z' });
        await upsertEntry(db, w.viewer, laptop, start, NOW);
        await upsertEntry(db, w.viewer, randomUUID(), w.entry({ startedAt: '2026-11-05T10:00:00Z' }), NOW);
        return { ...w, laptop, start };
      }

      it('records why it was closed: takeover, device, and nothing for older rows', async () => {
        const { viewer, laptop, entry } = await takenOver();
        expect(await entryRow(laptop)).toMatchObject({
          endedAt: new Date('2026-11-05T10:00:00Z'),
          closedReason: 'takeover',
        });
        const own = randomUUID();
        await upsertEntry(db, viewer, own, entry({ startedAt: '2026-11-05T06:00:00Z', endedAt: '2026-11-05T07:00:00Z' }), NOW);
        expect((await entryRow(own))!.closedReason).toBe('device');
        const running = (await getRunningEntry(db, viewer))!;
        expect((await entryRow(running.id))!.closedReason).toBeNull();
        await upsertEntry(db, viewer, running.id, entry({ startedAt: running.startedAt, endedAt: '2026-11-05T11:00:00Z' }), NOW);
        expect((await entryRow(running.id))!.closedReason).toBe('device');
      });

      it("accepts the device's own earlier stop once: it shortens the entry, then the entry is the device's", async () => {
        // The laptop stopped at 09:30 while offline; its queued stop arrives after the takeover.
        const { viewer, laptop, start } = await takenOver();
        const stopped = await upsertEntry(db, viewer, laptop, { ...start, endedAt: '2026-11-05T09:30:00Z' }, NOW);
        expect(stopped).toMatchObject({ id: laptop, endedAt: '2026-11-05T09:30:00.000Z' });
        expect(await entryRow(laptop)).toMatchObject({ endedAt: new Date('2026-11-05T09:30:00Z'), closedReason: 'device' });
        // A retry of that stop is the same answer; anything else is closed for good.
        expect(await upsertEntry(db, viewer, laptop, { ...start, endedAt: '2026-11-05T09:30:00Z' }, NOW)).toEqual(stopped);
        await expectCode(upsertEntry(db, viewer, laptop, { ...start, endedAt: '2026-11-05T09:00:00Z' }, NOW), 'entry_closed', 409);
        expect((await entryRow(laptop))!.endedAt).toEqual(new Date('2026-11-05T09:30:00Z'));
      });

      it('never extends it, nor moves anything but the end', async () => {
        const { company, viewer, laptop, start } = await takenOver();
        const other = await addProject(company.id, 'Mobile');
        const before = await entryRow(laptop);
        for (const over of [
          { endedAt: '2026-11-05T10:30:00Z' }, // later than the takeover
          { endedAt: '2026-11-05T09:30:00Z', projectId: other.project.id, taskId: other.task.id },
          { endedAt: '2026-11-05T09:30:00Z', taskId: null },
          { endedAt: '2026-11-05T09:30:00Z', source: 'extension' as const },
          { endedAt: '2026-11-05T09:30:00Z', startedAt: '2026-11-05T08:10:00Z' },
        ]) {
          await expectCode(upsertEntry(db, viewer, laptop, { ...start, ...over }, NOW), 'entry_closed', 409);
        }
        // Not after its start.
        await expectCode(upsertEntry(db, viewer, laptop, { ...start, endedAt: start.startedAt }, NOW), 'validation', 422);
        expect(await entryRow(laptop)).toEqual(before);
        // The stop at the stored end is a plain retry.
        expect(await upsertEntry(db, viewer, laptop, { ...start, endedAt: '2026-11-05T10:00:00Z' }, NOW)).toMatchObject({
          endedAt: '2026-11-05T10:00:00.000Z',
        });
      });

      it('an entry closed for the company status takes the stop too, read-only included; others stay immutable', async () => {
        const { company, viewer, entry } = await world();
        const forced = randomUUID();
        const old = randomUUID();
        const own = randomUUID();
        const span = (s: string, e: string) => entry({ startedAt: s, endedAt: e });
        await upsertEntry(db, viewer, forced, span('2026-11-05T06:00:00Z', '2026-11-05T07:00:00Z'), NOW);
        await upsertEntry(db, viewer, old, span('2026-11-05T07:00:00Z', '2026-11-05T08:00:00Z'), NOW);
        await upsertEntry(db, viewer, own, span('2026-11-05T08:00:00Z', '2026-11-05T09:00:00Z'), NOW);
        // What Plan 3 writes when the seller suspends the company, and a row from before the column.
        await db.update(timeEntries).set({ closedReason: 'status' }).where(eq(timeEntries.id, forced));
        await db.update(timeEntries).set({ closedReason: null }).where(eq(timeEntries.id, old));
        await db.update(companies).set({ status: 'read_only' }).where(eq(companies.id, company.id));
        const ro = { ...viewer, companyStatus: 'read_only' as const };

        expect(await upsertEntry(db, ro, forced, span('2026-11-05T06:00:00Z', '2026-11-05T06:40:00Z'), NOW)).toMatchObject({
          endedAt: '2026-11-05T06:40:00.000Z',
        });
        expect((await entryRow(forced))!.closedReason).toBe('device');
        await expectCode(upsertEntry(db, ro, old, span('2026-11-05T07:00:00Z', '2026-11-05T07:30:00Z'), NOW), 'entry_closed', 409);
        await expectCode(upsertEntry(db, ro, own, span('2026-11-05T08:00:00Z', '2026-11-05T08:30:00Z'), NOW), 'entry_closed', 409);
      });
    });

    it("a manual entry can't be modified or re-sourced through the device API", async () => {
      const { viewer, project, entry } = await world();
      const [manual] = await db
        .insert(timeEntries)
        .values({
          companyId: viewer.companyId,
          membershipId: viewer.membershipId,
          projectId: project.id,
          startedAt: new Date('2026-11-05T08:00:00Z'),
          endedAt: new Date('2026-11-05T09:00:00Z'),
          source: 'manual',
          workDay: '2026-11-05',
        })
        .returning();
      const span = { startedAt: '2026-11-05T08:00:00Z', endedAt: '2026-11-05T09:00:00Z', taskId: null };
      const put = (over: Partial<EntryUpsert>) =>
        upsertEntry(db, viewer, manual!.id, entry({ ...span, ...over }), NOW);
      await expectCode(put({ source: 'desktop' }), 'entry_closed', 409);
      await expectCode(put({ source: 'desktop', endedAt: '2026-11-05T10:00:00Z' }), 'entry_closed', 409);
      await expectCode(put({ source: 'extension', endedAt: null }), 'entry_closed', 409);
      await expectCode(put({ source: 'manual', endedAt: '2026-11-05T10:00:00Z' }), 'validation', 422);
      expect(await entryRow(manual!.id)).toEqual(manual);
    });

    it("moving a running entry's start or source → validation; project changes are fine", async () => {
      const { company, viewer, entry } = await world();
      const a = randomUUID();
      const start = entry({ startedAt: '2026-11-05T09:00:00Z' });
      const running = await upsertEntry(db, viewer, a, start, NOW);
      await expectCode(
        upsertEntry(db, viewer, a, { ...start, startedAt: '2026-11-05T08:00:00Z' }, NOW),
        'validation',
        422,
      );
      await expectCode(
        upsertEntry(db, viewer, a, { ...start, startedAt: '2026-11-05T09:30:00Z' }, NOW),
        'validation',
        422,
      );
      await expectCode(upsertEntry(db, viewer, a, { ...start, source: 'extension' }, NOW), 'validation', 422);
      // nor while stopping it
      await expectCode(
        upsertEntry(
          db,
          viewer,
          a,
          { ...start, startedAt: '2026-11-05T08:00:00Z', endedAt: '2026-11-05T10:00:00Z' },
          NOW,
        ),
        'validation',
        422,
      );
      expect(await getRunningEntry(db, viewer)).toEqual(running);

      // running → running with another project/task
      const other = await addProject(company.id, 'Mobile');
      const moved = await upsertEntry(
        db,
        viewer,
        a,
        { ...start, projectId: other.project.id, taskId: other.task.id },
        NOW,
      );
      expect(moved).toEqual({ ...running, projectId: other.project.id, taskId: other.task.id });
      // but not onto a task that belongs to a different project
      await expectCode(
        upsertEntry(db, viewer, a, { ...start, projectId: other.project.id }, NOW),
        'not_found',
        404,
      );
    });

    it('new entries may not start more than 7 days ago', async () => {
      const { viewer, entry } = await world();
      const DAY = 24 * HOUR;
      const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt: at(-7 * DAY - MIN) }), NOW),
        'validation',
        422,
      );
      await expectCode(
        upsertEntry(
          db,
          viewer,
          randomUUID(),
          entry({ startedAt: at(-7 * DAY - 2 * HOUR), endedAt: at(-7 * DAY - HOUR) }),
          NOW,
        ),
        'validation',
        422,
      );
      await upsertEntry(
        db,
        viewer,
        randomUUID(),
        entry({ startedAt: at(-7 * DAY + MIN), endedAt: at(-7 * DAY + HOUR) }),
        NOW,
      );
    });

    it('the 7-day limit applies to new entries only', async () => {
      const { viewer, entry } = await world();
      const DAY = 24 * HOUR;
      const startedAt = new Date(NOW.getTime() - 7 * DAY + HOUR);
      const a = randomUUID();
      const start = entry({ startedAt: startedAt.toISOString() });
      await upsertEntry(db, viewer, a, start, NOW);
      // two hours later the start is more than 7 days old; the stop, its retry and a stale start still work
      const later = new Date(NOW.getTime() + 2 * HOUR);
      const stop = { ...start, endedAt: later.toISOString() };
      const stopped = await upsertEntry(db, viewer, a, stop, later);
      expect(stopped.endedAt).toBe(new Date(startedAt.getTime() + DAY).toISOString());
      expect(await upsertEntry(db, viewer, a, stop, later)).toEqual(stopped);
      expect(await upsertEntry(db, viewer, a, start, later)).toEqual(stopped);
    });

    it("'0000-01-01T00:00:00Z' → 422", async () => {
      const { viewer, entry } = await world();
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt: '0000-01-01T00:00:00Z' }), NOW),
        'validation',
        422,
      );
      // and as the new start of an existing entry
      const a = randomUUID();
      await upsertEntry(db, viewer, a, entry(), NOW);
      await expectCode(
        upsertEntry(db, viewer, a, entry({ startedAt: '0000-01-01T00:00:00Z' }), NOW),
        'validation',
        422,
      );
    });
  });

  describe('24-hour clamp when closing a running entry', () => {
    const START = new Date(NOW.getTime() - 60 * HOUR).toISOString(); // 2026-11-03T00:00Z
    const PLUS_24 = '2026-11-04T00:00:00.000Z';

    it('stopping a running entry that is 60 h old ends it at start + 24 h', async () => {
      const { viewer, entry } = await world();
      const a = randomUUID();
      await upsertEntry(db, viewer, a, entry({ startedAt: START }), NOW);
      const stop = entry({ startedAt: START, endedAt: NOW.toISOString() });
      const stopped = await upsertEntry(db, viewer, a, stop, NOW);
      expect(stopped.endedAt).toBe(PLUS_24);
      expect((await entryRow(a))!.endedAt).toEqual(new Date(PLUS_24));
      // a retry of the same stop is the same clamped answer, not a conflict
      expect(await upsertEntry(db, viewer, a, stop, new Date(NOW.getTime() + MIN))).toEqual(stopped);
    });

    it('starting a new timer when the old one is 60 h old closes the old one at + 24 h', async () => {
      const { viewer, entry, membership } = await world();
      const old = randomUUID();
      await upsertEntry(db, viewer, old, entry({ startedAt: START }), NOW);
      const s = randomUUID();
      await upsertEntry(db, viewer, s, entry({ startedAt: '2026-11-05T11:50:00Z' }), NOW);
      expect((await entryRow(old))!.endedAt).toEqual(new Date(PLUS_24));
      expect((await getRunningEntry(db, viewer))!.id).toBe(s);
      expect(await closedOverlaps(membership.id)).toEqual([]);
    });

    it('a brand-new closed entry longer than 24 h is still rejected', async () => {
      const { viewer, entry } = await world();
      await expectCode(
        upsertEntry(db, viewer, randomUUID(), entry({ startedAt: START, endedAt: NOW.toISOString() }), NOW),
        'validation',
        422,
      );
    });
  });

  describe('after a status change: work that ended by then still counts (spec §5.3a)', () => {
    /** The seller changed the company's status at 11:00; the requests arrive at 12:00. */
    const T = new Date('2026-11-05T11:00:00Z');
    async function frozenWorld(status: 'read_only' | 'suspended') {
      const w = await world();
      const seller = await insertUser(db, { isSuperAdmin: true });
      await setCompanyStatus(db, { companyId: w.company.id, status, actorUserId: seller.id, now: T });
      return { ...w, frozen: { ...w.viewer, companyStatus: status, companyFrozenSince: T } };
    }
    const span = (startedAt: string, endedAt: string | null) => ({ startedAt, endedAt });

    it('frozenAllows: active writes anything; frozen, only time that ended by the change', () => {
      const end = (iso: string) => new Date(iso);
      const active = { companyStatus: 'active' as const, companyFrozenSince: null };
      expect(frozenAllows(active, end('2030-01-01T00:00:00Z'))).toBe(true);
      expect(frozenAllows(active, null)).toBe(true);
      for (const companyStatus of ['read_only', 'suspended'] as const) {
        const frozen = { companyStatus, companyFrozenSince: T };
        expect(frozenAllows(frozen, end('2026-11-05T10:00:00Z'))).toBe(true);
        expect(frozenAllows(frozen, T)).toBe(true); // at the change instant itself
        expect(frozenAllows(frozen, new Date(T.getTime() + 1))).toBe(false);
        expect(frozenAllows(frozen, null)).toBe(false); // still running: it never ends by then
        // A status changed before the column existed has no instant: nothing passes.
        expect(frozenAllows({ companyStatus, companyFrozenSince: null }, end('2020-01-01T00:00:00Z'))).toBe(false);
      }
    });

    it('a closed entry that ended before the change is accepted after it', async () => {
      for (const status of ['read_only', 'suspended'] as const) {
        const { frozen, entry } = await frozenWorld(status);
        // A laptop offline since 08:00 sends the entries it closed then.
        const early = await upsertEntry(db, frozen, randomUUID(), entry(span('2026-11-05T08:00:00Z', '2026-11-05T09:30:00Z')), NOW);
        expect(early).toMatchObject({ startedAt: '2026-11-05T08:00:00.000Z', endedAt: '2026-11-05T09:30:00.000Z' });
        // ending exactly at the change counts as before it
        const atT = await upsertEntry(db, frozen, randomUUID(), entry(span('2026-11-05T10:00:00Z', T.toISOString())), NOW);
        expect(atT.endedAt).toBe(T.toISOString());
      }
    });

    it('a closed entry ending after the change is company_read_only', async () => {
      for (const status of ['read_only', 'suspended'] as const) {
        const { frozen, entry } = await frozenWorld(status);
        for (const s of [
          span('2026-11-05T10:00:00Z', '2026-11-05T11:00:01Z'), // runs one second past it
          span('2026-11-05T11:10:00Z', '2026-11-05T11:40:00Z'), // all of it after
        ]) {
          await expectCode(upsertEntry(db, frozen, randomUUID(), entry(s), NOW), 'company_read_only', 403);
        }
        expect(await db.select().from(timeEntries).where(eq(timeEntries.membershipId, frozen.membershipId))).toEqual([]);
      }
    });

    it('a new running entry is company_read_only', async () => {
      for (const status of ['read_only', 'suspended'] as const) {
        const { frozen, entry } = await frozenWorld(status);
        // started before the change or after it, it would run on past it
        for (const startedAt of ['2026-11-05T10:00:00Z', '2026-11-05T11:30:00Z']) {
          await expectCode(upsertEntry(db, frozen, randomUUID(), entry({ startedAt }), NOW), 'company_read_only', 403);
        }
        expect(await getRunningEntry(db, frozen)).toBeNull();
      }
    });
  });

  describe('recordBlocks', () => {
    async function withEntry(over: Partial<EntryUpsert> = {}) {
      const w = await world();
      const entryId = randomUUID();
      await upsertEntry(
        db,
        w.viewer,
        entryId,
        w.entry({ startedAt: '2026-11-05T08:00:00Z', endedAt: '2026-11-05T10:00:00Z', ...over }),
        NOW,
      );
      const block = (b: Partial<BlockUpload> = {}): BlockUpload => ({
        entryId,
        blockStart: '2026-11-05T08:10:00Z',
        trackedSeconds: 600,
        activeSeconds: 450,
        keyboardSeconds: 300,
        mouseSeconds: 420,
        idleSeconds: 0,
        apps: [
          { kind: 'app', name: 'Figma', title: 'Homepage — Figma', seconds: 400 },
          { kind: 'domain', name: 'https://mail.google.com/mail/u/0', title: 'Inbox (3)', seconds: 200 },
        ],
        ...b,
      });
      return { ...w, entryId, block };
    }
    const usage = () => db.select().from(appUsage).orderBy(appUsage.seconds);

    it('blocks are idempotent', async () => {
      const { viewer, block, entryId, membership } = await withEntry();
      expect(await recordBlocks(db, viewer, [block()], NOW)).toEqual({ accepted: 1, rejected: [] });
      expect(await recordBlocks(db, viewer, [block()], NOW)).toEqual({ accepted: 1, rejected: [] });
      const rows = await db.select().from(activityBlocks);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        companyId: viewer.companyId,
        membershipId: membership.id,
        timeEntryId: entryId,
        blockStart: new Date('2026-11-05T08:10:00Z'),
        workDay: '2026-11-05',
        trackedSeconds: 600,
        activeSeconds: 450,
        keyboardSeconds: 300,
        mouseSeconds: 420,
        idleSeconds: 0,
      });
      expect(await usage()).toHaveLength(2);

      // a re-upload replaces the block and its apps
      await recordBlocks(
        db,
        viewer,
        [block({ activeSeconds: 100, apps: [{ kind: 'app', name: 'Slack', seconds: 90 }] })],
        NOW,
      );
      expect((await db.select().from(activityBlocks))[0]!.activeSeconds).toBe(100);
      expect((await usage()).map((u) => u.name)).toEqual(['Slack']);
    });

    it('block work day is copied from the entry', async () => {
      const { company, membership, viewer, entry } = await world();
      await addSchedule(
        company.id,
        { scope: 'member', membershipId: membership.id },
        { weekdays: [1, 2, 3, 4, 5, 6, 7], startMinute: 22 * 60, endMinute: 6 * 60 },
      );
      const now = new Date('2026-11-06T02:00:00Z');
      const entryId = randomUUID();
      await upsertEntry(db, viewer, entryId, entry({ startedAt: '2026-11-05T21:00:00Z' }), now);
      await recordBlocks(
        db,
        viewer,
        [
          {
            entryId,
            blockStart: '2026-11-06T00:30:00Z',
            trackedSeconds: 600,
            activeSeconds: 600,
            keyboardSeconds: 0,
            mouseSeconds: 0,
            idleSeconds: 0,
            apps: [],
          },
        ],
        now,
      );
      expect((await db.select().from(activityBlocks))[0]!.workDay).toBe('2026-11-05');
    });

    it('misaligned block rejected', async () => {
      const { viewer, block } = await withEntry();
      for (const blockStart of ['2026-11-05T08:05:00Z', '2026-11-05T08:10:30Z']) {
        await expectCode(recordBlocks(db, viewer, [block({ blockStart })], NOW), 'validation', 422);
      }
      await expectCode(
        recordBlocks(db, viewer, [block({ trackedSeconds: 300, activeSeconds: 301 })], NOW),
        'validation',
        422,
      );
      expect(await db.select().from(activityBlocks)).toHaveLength(0);
    });

    it('a block naming an unknown entry is rejected by index; the others are stored', async () => {
      const { viewer, block } = await withEntry();
      const res = await recordBlocks(
        db,
        viewer,
        [block(), block({ blockStart: '2026-11-05T08:20:00Z', entryId: randomUUID() })],
        NOW,
      );
      expect(res).toEqual({ accepted: 1, rejected: [{ index: 1, code: 'not_found' }] });
      const rows = await db.select().from(activityBlocks);
      expect(rows.map((r) => r.blockStart)).toEqual([new Date('2026-11-05T08:10:00Z')]);
      expect(await db.select().from(appUsage)).toHaveLength(2);
    });

    it("an offline laptop's late batch: blocks inside its entry stored, the rest rejected by index", async () => {
      const { viewer, entry } = await world();
      // The laptop starts a timer at 08:00, then loses its connection.
      const laptop = randomUUID();
      await upsertEntry(db, viewer, laptop, entry({ startedAt: '2026-11-05T08:00:00Z' }), new Date('2026-11-05T08:00:20Z'));
      // At 09:00 the extension starts one: the laptop's entry is closed at 09:00.
      const browser = randomUUID();
      await upsertEntry(
        db,
        viewer,
        browser,
        entry({ startedAt: '2026-11-05T09:00:00Z', source: 'extension' }),
        new Date('2026-11-05T09:00:20Z'),
      );
      // Back online at 10:00, the laptop sends the blocks it queued, 08:00 to 09:50.
      const queued: BlockUpload[] = Array.from({ length: 12 }, (_, i) => ({
        entryId: laptop,
        blockStart: new Date(Date.parse('2026-11-05T08:00:00Z') + i * 10 * MIN).toISOString(),
        trackedSeconds: 600,
        activeSeconds: 420,
        keyboardSeconds: 200,
        mouseSeconds: 380,
        idleSeconds: 0,
        apps: [{ kind: 'app', name: 'Figma', seconds: 600 }],
      }));
      const res = await recordBlocks(db, viewer, queued, new Date('2026-11-05T10:00:00Z'));
      expect(res).toEqual({
        accepted: 6,
        rejected: [6, 7, 8, 9, 10, 11].map((index) => ({ index, code: 'block_outside_entry' })),
      });
      const rows = await db.select().from(activityBlocks).orderBy(activityBlocks.blockStart);
      expect(rows.map((r) => [r.timeEntryId, r.blockStart.toISOString()])).toEqual(
        queued.slice(0, 6).map((b) => [laptop, new Date(b.blockStart).toISOString()]),
      );
      // The recovery path: read the entry back for the end the server stored, drop the rest.
      expect((await getEntry(db, viewer, laptop)).endedAt).toBe('2026-11-05T09:00:00.000Z');
    });

    it('batch limits: 50 blocks, 100 apps, no duplicates', async () => {
      const { viewer, block } = await withEntry({
        startedAt: '2026-11-05T00:00:00Z',
        endedAt: '2026-11-05T11:50:00Z',
      });
      const at = (i: number) => new Date(Date.UTC(2026, 10, 5, 0) + i * 600_000).toISOString();
      const many = Array.from({ length: 51 }, (_, i) => block({ blockStart: at(i) }));
      await expectCode(recordBlocks(db, viewer, many, NOW), 'validation', 422);
      const apps = Array.from({ length: 101 }, (_, i) => ({ kind: 'app' as const, name: `a${i}`, seconds: 1 }));
      await expectCode(recordBlocks(db, viewer, [block({ apps })], NOW), 'validation', 422);
      await expectCode(recordBlocks(db, viewer, [block(), block()], NOW), 'validation', 422);
      expect(await recordBlocks(db, viewer, many.slice(0, 50), NOW)).toEqual({ accepted: 50, rejected: [] });
      expect(await recordBlocks(db, viewer, [], NOW)).toEqual({ accepted: 0, rejected: [] });
    });

    it('window titles dropped unless enabled', async () => {
      const { company, viewer, block } = await withEntry();
      await recordBlocks(db, viewer, [block()], NOW);
      expect((await usage()).map((u) => u.title)).toEqual([null, null]);

      await db.update(companies).set({ trackWindowTitles: true }).where(eq(companies.id, company.id));
      await recordBlocks(db, viewer, [block()], NOW);
      expect((await usage()).map((u) => u.title)).toEqual(['Inbox (3)', 'Homepage — Figma']);
    });

    it('full URL reduced to domain', async () => {
      const { company, viewer, block } = await withEntry();
      const apps: BlockUpload['apps'] = [
        { kind: 'domain', name: 'https://mail.google.com/mail/u/0', seconds: 1 },
        { kind: 'domain', name: 'Docs.Google.com/document/d/abc?usp=sharing', seconds: 2 },
        { kind: 'domain', name: 'GitHub.com', seconds: 3 },
        { kind: 'domain', name: 'file:///C:/Users/sara/payslip.pdf', seconds: 4 },
        { kind: 'app', name: 'Visual Studio Code', seconds: 5 },
      ];
      await recordBlocks(db, viewer, [block({ apps })], NOW);
      // the unparseable file URL is dropped rather than stored with its path
      expect((await usage()).map((u) => [u.kind, u.name])).toEqual([
        ['domain', 'mail.google.com'],
        ['domain', 'docs.google.com'],
        ['domain', 'github.com'],
        ['app', 'Visual Studio Code'],
      ]);

      await db.update(companies).set({ trackFullUrls: true }).where(eq(companies.id, company.id));
      await recordBlocks(db, viewer, [block({ apps })], NOW);
      expect((await usage()).map((u) => u.name)).toEqual(apps.map((a) => a.name));
    });

    it("a block must reference one of the viewer's own entries", async () => {
      const { company, viewer, block, entry } = await withEntry();
      const other = await colleague(company.id);
      const othersEntry = randomUUID();
      await upsertEntry(db, other, othersEntry, entry({ endedAt: '2026-11-05T10:00:00Z' }), NOW);
      const notFound = { accepted: 0, rejected: [{ index: 0, code: 'not_found' }] };
      expect(await recordBlocks(db, viewer, [block({ entryId: othersEntry })], NOW)).toEqual(notFound);
      expect(await recordBlocks(db, other, [block()], NOW)).toEqual(notFound);
      expect(await recordBlocks(db, viewer, [block({ entryId: randomUUID() })], NOW)).toEqual(notFound);

      const elsewhere = await insertCompany(db);
      const stranger = await colleague(elsewhere.id);
      expect(await recordBlocks(db, stranger, [block()], NOW)).toEqual(notFound);
      expect(await db.select().from(activityBlocks)).toHaveLength(0);
    });

    it('a block must overlap its entry and not start in the future', async () => {
      const { viewer, block, entry } = await withEntry(); // 08:00–10:00
      const at = (blockStart: string) => recordBlocks(db, viewer, [block({ blockStart })], NOW);
      const outside = { accepted: 0, rejected: [{ index: 0, code: 'block_outside_entry' }] };
      expect(await at('2026-11-05T07:50:00Z')).toEqual(outside); // ends as the entry starts
      expect(await at('2026-11-05T10:00:00Z')).toEqual(outside); // starts as the entry ends
      expect(await at('2026-11-05T09:50:00Z')).toEqual({ accepted: 1, rejected: [] });
      expect(await at('2026-11-05T08:00:00Z')).toEqual({ accepted: 1, rejected: [] });

      // running entry from 11:00, now is 12:00
      const running = randomUUID();
      await upsertEntry(db, viewer, running, entry({ startedAt: '2026-11-05T11:00:00Z' }), NOW);
      const on = (blockStart: string) =>
        recordBlocks(db, viewer, [block({ entryId: running, blockStart })], NOW);
      expect(await on('2026-11-05T11:50:00Z')).toEqual({ accepted: 1, rejected: [] });
      expect(await on('2026-11-05T12:00:00Z')).toEqual(outside);
      expect(await on('2026-11-05T12:10:00Z')).toEqual({
        accepted: 0,
        rejected: [{ index: 0, code: 'validation' }],
      });
    });

    it('a block cannot start in the future, even inside its entry', async () => {
      // the entry ends within the 5-minute clock-skew margin, so the 12:00 block overlaps it
      const { viewer, block } = await withEntry({
        startedAt: '2026-11-05T10:30:00Z',
        endedAt: '2026-11-05T12:03:00Z',
      });
      const at12 = [block({ blockStart: '2026-11-05T11:50:00Z' }), block({ blockStart: '2026-11-05T12:00:00Z' })];
      expect(await recordBlocks(db, viewer, at12, new Date('2026-11-05T11:58:00Z'))).toEqual({
        accepted: 1,
        rejected: [{ index: 1, code: 'validation' }],
      });
      expect(await recordBlocks(db, viewer, at12, new Date('2026-11-05T12:00:00Z'))).toEqual({
        accepted: 2,
        rejected: [],
      });
    });

    /** A timer running from 08:00; the seller suspends the company at 09:35, closing it there. */
    async function suspendedAt0935() {
      const w = await world();
      const entryId = randomUUID();
      await upsertEntry(db, w.viewer, entryId, w.entry({ startedAt: '2026-11-05T08:00:00Z' }), new Date('2026-11-05T08:00:20Z'));
      const T = new Date('2026-11-05T09:35:00Z');
      const seller = await insertUser(db, { isSuperAdmin: true });
      await setCompanyStatus(db, { companyId: w.company.id, status: 'suspended', actorUserId: seller.id, now: T });
      const frozen = { ...w.viewer, companyStatus: 'suspended' as const, companyFrozenSince: T };
      const block = (blockStart: string, entry = entryId): BlockUpload => ({
        entryId: entry,
        blockStart,
        trackedSeconds: 600,
        activeSeconds: 420,
        keyboardSeconds: 200,
        mouseSeconds: 380,
        idleSeconds: 0,
        apps: [{ kind: 'app', name: 'Figma', seconds: 600 }],
      });
      return { ...w, frozen, entryId, block };
    }

    it('blocks: in one batch, the slot before the change is stored and the slot after is rejected company_read_only', async () => {
      const { frozen, entryId, block } = await suspendedAt0935();
      // The laptop was offline from 09:00 and sends its queue at 12:00.
      const res = await recordBlocks(
        db,
        frozen,
        [
          block('2026-11-05T09:10:00Z'), // ends 09:20: stored
          block('2026-11-05T09:20:00Z'), // ends 09:30: stored
          block('2026-11-05T09:30:00Z'), // ends 09:40, after the change: its counts hold later time
          block('2026-11-05T09:40:00Z'),
          block('2026-11-05T09:00:00Z', randomUUID()), // before the change, but no such entry
        ],
        NOW,
      );
      expect(res).toEqual({
        accepted: 2,
        rejected: [
          { index: 2, code: 'company_read_only' },
          { index: 3, code: 'company_read_only' },
          { index: 4, code: 'not_found' },
        ],
      });
      const rows = await db.select().from(activityBlocks).orderBy(activityBlocks.blockStart);
      expect(rows.map((r) => [r.timeEntryId, r.blockStart.toISOString()])).toEqual([
        [entryId, '2026-11-05T09:10:00.000Z'],
        [entryId, '2026-11-05T09:20:00.000Z'],
      ]);
      expect(await db.select().from(appUsage)).toHaveLength(2);
    });

    it('blocks: a batch entirely after the change is 403 company_read_only', async () => {
      const { frozen, block } = await suspendedAt0935();
      await expectCode(
        recordBlocks(db, frozen, [block('2026-11-05T09:30:00Z'), block('2026-11-05T09:40:00Z')], NOW),
        'company_read_only',
        403,
      );
      // as before: an empty batch from a frozen company is refused whole too
      await expectCode(recordBlocks(db, frozen, [], NOW), 'company_read_only', 403);
      expect(await db.select().from(activityBlocks)).toHaveLength(0);
    });

    it('read-only company cannot upload blocks', async () => {
      const { viewer, block } = await withEntry();
      for (const companyStatus of ['read_only', 'suspended'] as const) {
        await expectCode(
          recordBlocks(db, { ...viewer, companyStatus }, [block()], NOW),
          'company_read_only',
          403,
        );
      }
      expect(await db.select().from(activityBlocks)).toHaveLength(0);
    });
  });

  describe('reduceToHost', () => {
    it('keeps only a lowercase host name', () => {
      expect(reduceToHost('https://mail.google.com/mail/u/0')).toBe('mail.google.com');
      expect(reduceToHost('Mail.Google.COM')).toBe('mail.google.com');
      expect(reduceToHost('  mail.google.com/mail?x=1#top ')).toBe('mail.google.com');
      expect(reduceToHost('http://sara:secret@Example.com:8080/a?b')).toBe('example.com');
      expect(reduceToHost('localhost:3000/admin')).toBe('localhost');
      expect(reduceToHost('chrome://settings/passwords')).toBe('settings');
    });

    it('returns null when there is no host to keep', () => {
      expect(reduceToHost('file:///C:/Users/sara/payslip.pdf')).toBeNull();
      expect(reduceToHost('about:blank')).toBeNull();
      expect(reduceToHost('')).toBeNull();
      expect(reduceToHost('   ')).toBeNull();
    });
  });

  describe('heartbeat', () => {
    it('upserts presence', async () => {
      const { viewer, membership } = await world();
      await heartbeat(db, viewer, 'windows', NOW);
      const later = new Date(NOW.getTime() + MIN);
      await heartbeat(db, viewer, 'chrome', later);
      expect(await db.select().from(presence)).toEqual([
        {
          membershipId: membership.id,
          companyId: viewer.companyId,
          lastHeartbeatAt: later,
          platform: 'chrome',
        },
      ]);
    });

    it('still works for a read-only company', async () => {
      const { viewer } = await world();
      await heartbeat(db, { ...viewer, companyStatus: 'read_only' }, 'macos', NOW);
      expect(await db.select().from(presence)).toHaveLength(1);
    });

    it('rejects an unknown platform', async () => {
      const { viewer } = await world();
      await expectCode(heartbeat(db, viewer, 'linux', NOW), 'validation', 422);
    });
  });

  describe('me', () => {
    it('me with no projects', async () => {
      const company = await insertCompany(db, { name: 'Atlas', timezone: 'Europe/Paris' });
      const user = await insertUser(db, { name: 'Sam', email: 'sam@example.com', locale: 'en' });
      const membership = await insertMembership(db, company.id, user.id, 'manager');
      expect(await getMe(db, viewerFor(membership))).toEqual({
        user: { id: user.id, name: 'Sam', email: 'sam@example.com', locale: 'en' },
        membership: { id: membership.id, role: 'manager' },
        company: {
          id: company.id,
          name: 'Atlas',
          timezone: 'Europe/Paris',
          status: 'active',
          tracking: {
            screenshotsPer10Min: 1,
            blurScreenshots: false,
            idleMinutes: 5,
            trackWindowTitles: false,
            trackFullUrls: false,
          },
        },
        projects: [],
      });
    });

    it('lists the projects open for tracking', async () => {
      const { viewer, company } = await world();
      const archived = await addProject(company.id, 'Old');
      await db.update(projects).set({ archivedAt: NOW }).where(eq(projects.id, archived.project.id));
      await addProject((await insertCompany(db)).id, 'Not mine');
      const me = await getMe(db, viewer);
      expect(me.projects).toEqual(await listProjectsForTracking(db, viewer));
      expect(me.projects.map((p) => p.name)).toEqual(['Website']);
      expect(me.projects[0]!.tasks.map((t) => t.name)).toEqual(['Design']);
    });
  });

  describe('issueDeviceKey', () => {
    async function account(status: 'active' | 'deactivated' = 'active') {
      const company = await insertCompany(db);
      const user = await insertUser(db, { email: 'sara@example.com' });
      const membership = await insertMembership(db, company.id, user.id, 'employee', status);
      return { company, user, membership };
    }
    const device = { deviceName: 'Sara PC', platform: 'windows' } as const;
    const issue = (userId: string) => issueDeviceKey(db, userId, device, NOW);

    it('creates a device session and returns me', async () => {
      const { user, membership } = await account();
      const { token, me } = await issue(user.id);
      expect(me.user.id).toBe(user.id);
      expect(me.membership.id).toBe(membership.id);
      const [session] = await db.select().from(sessions);
      expect(session).toMatchObject({ userId: user.id, kind: 'device', deviceName: 'Sara PC', platform: 'windows' });
      expect(await viewerFromToken(db, token, NOW)).not.toBeNull();
    });

    it('checks the device fields again, whoever calls it: 422 validation, and no key', async () => {
      const { user } = await account();
      const bad: Array<Record<string, unknown>> = [
        { deviceName: '', platform: 'windows' },
        { deviceName: '   ', platform: 'windows' },
        { deviceName: 'x'.repeat(121), platform: 'windows' },
        { deviceName: 'Sara PC', platform: 'linux' },
        { deviceName: 'Sara PC' },
        { platform: 'windows' },
      ];
      for (const device of bad) {
        await expectCode(issueDeviceKey(db, user.id, device as never, NOW), 'validation', 422);
      }
      expect(await db.select().from(sessions)).toHaveLength(0);
      // the name is trimmed
      await issueDeviceKey(db, user.id, { deviceName: '  Sara PC  ', platform: 'macos' }, NOW);
      expect(await db.select().from(sessions)).toMatchObject([{ deviceName: 'Sara PC', platform: 'macos' }]);
    });

    it('an unknown user, a seller and a user without a company are unauthorized', async () => {
      await account();
      await expectCode(issue(randomUUID()), 'unauthorized', 401);
      const seller = await insertUser(db, { email: 'seller@quart.app', isSuperAdmin: true });
      await expectCode(issue(seller.id), 'unauthorized', 401);
      const loner = await insertUser(db, { email: 'loner@example.com' });
      await expectCode(issue(loner.id), 'unauthorized', 401);
      expect(await db.select().from(sessions)).toHaveLength(0);
    });

    async function setStatus(companyId: string, status: 'read_only' | 'suspended') {
      const seller = await insertUser(db, { isSuperAdmin: true });
      await setCompanyStatus(db, { companyId, status, actorUserId: seller.id, now: NOW });
    }

    it("a suspended company's member gets 403 company_suspended and no session", async () => {
      const { company, user } = await account();
      await setStatus(company.id, 'suspended');
      await expectCode(issue(user.id), 'company_suspended', 403);
      expect(await db.select().from(sessions)).toHaveLength(0);
    });

    it("a suspended company's deactivated member is still unauthorized", async () => {
      const { company, user } = await account('deactivated');
      await setStatus(company.id, 'suspended');
      await expectCode(issue(user.id), 'unauthorized', 401);
      expect(await db.select().from(sessions)).toHaveLength(0);
    });

    it('a read_only member still gets a key', async () => {
      const { company, user } = await account();
      await setStatus(company.id, 'read_only');
      const { token, me } = await issue(user.id);
      expect(me.company.status).toBe('read_only');
      expect(await viewerFromToken(db, token, NOW)).toMatchObject({
        companyStatus: 'read_only',
        companyFrozenSince: NOW,
      });
    });

    it('a deactivated member is unauthorized and keeps no session', async () => {
      const { membership, user } = await account('deactivated');
      await expectCode(issue(user.id), 'unauthorized', 401);
      expect(await db.select().from(sessions)).toHaveLength(0);
      await db.update(memberships).set({ status: 'active' }).where(eq(memberships.id, membership.id));
      await issue(user.id);
    });
  });

  /** The service behind `POST /api/v1/auth/device-exchange` (the route's own tests: device-exchange.test.ts). */
  describe('deviceExchange', () => {
    let clerk: FakeClerk;
    beforeEach(() => {
      clerk = createFakeClerk({ now: () => NOW });
      setClerkForTests(clerk);
    });
    afterEach(() => {
      setClerkForTests(null);
      vi.unstubAllEnvs();
    });

    async function linked() {
      const company = await insertCompany(db);
      const user = await insertUser(db, { email: 'sara@example.com', clerkUserId: 'user_sara' });
      await insertMembership(db, company.id, user.id, 'employee');
      clerk.addUser({ id: 'user_sara', email: 'sara@example.com' });
      const clerkToken = clerk.issueSessionToken({ userId: 'user_sara', sessionId: 'sess_1', azp: 'quart-auth://app' });
      return { company, user, clerkToken };
    }
    const device = { deviceName: 'Sara PC', platform: 'windows' } as const;

    it('verifies the token for the desktop origin only, then ends in issueDeviceKey', async () => {
      const { user, clerkToken } = await linked();
      const verify = vi.spyOn(clerk, 'verifySessionToken');
      const { token, me } = await deviceExchange(db, { clerkToken, ...device }, NOW);
      expect(verify).toHaveBeenCalledTimes(1);
      expect(verify).toHaveBeenCalledWith(clerkToken, { authorizedParties: ['quart-auth://app'] });
      expect(me.user.id).toBe(user.id);
      expect(await db.select().from(sessions)).toMatchObject([{ userId: user.id, kind: 'device', deviceName: 'Sara PC' }]);
      expect(await viewerFromToken(db, token, NOW)).toMatchObject({ userId: user.id });

      vi.stubEnv('QUART_DESKTOP_ORIGIN', ' quart-auth://staging/ ');
      await expectCode(deviceExchange(db, { clerkToken, ...device }, NOW), 'unauthorized', 401);
      expect(verify).toHaveBeenLastCalledWith(clerkToken, { authorizedParties: ['quart-auth://staging'] });
    });

    it('checks the body before Clerk is asked: 422 validation', async () => {
      const { clerkToken } = await linked();
      await expectCode(deviceExchange(db, { clerkToken, deviceName: '', platform: 'windows' }, NOW), 'validation', 422);
      await expectCode(deviceExchange(db, { clerkToken: '', ...device }, NOW), 'validation', 422);
      await expectCode(deviceExchange(db, { ...device } as never, NOW), 'validation', 422);
      expect(clerk.calls).toEqual([]);
      expect(await db.select().from(sessions)).toHaveLength(0);
    });

    it('names the account state: account_incomplete, account_deactivated, seller_account, company_suspended', async () => {
      const { company, user, clerkToken } = await linked();
      const again = () => deviceExchange(db, { clerkToken, ...device }, NOW);
      await db.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.userId, user.id));
      await expectCode(again(), 'account_deactivated', 401);
      await db.update(memberships).set({ status: 'active' }).where(eq(memberships.userId, user.id));
      await setStatus(company.id, 'suspended');
      await expectCode(again(), 'company_suspended', 403);
      await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, user.id));
      await expectCode(again(), 'seller_account', 401);
      await db.delete(memberships).where(eq(memberships.userId, user.id));
      await db.update(users).set({ isSuperAdmin: false }).where(eq(users.id, user.id));
      await expectCode(again(), 'account_incomplete', 401);
      expect(await db.select().from(sessions)).toHaveLength(0);
    });

    async function setStatus(companyId: string, status: 'read_only' | 'suspended') {
      const seller = await insertUser(db, { isSuperAdmin: true });
      await setCompanyStatus(db, { companyId, status, actorUserId: seller.id, now: NOW });
    }
  });
});
