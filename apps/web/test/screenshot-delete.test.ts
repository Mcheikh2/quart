import { randomUUID } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBoard } from '@/server/board';
import { closeDb, type Db } from '@/server/db/client';
import {
  activityBlocks,
  appUsage,
  auditLog,
  companies,
  projects,
  schedules,
  screenshots,
  tasks,
  timeEntries,
} from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { deleteOwnScreenshot, listOwnScreenshots, screenshotKeys } from '@/server/screenshots';
import { setObjectStoreForTests, type ObjectStore } from '@/server/storage/object-store';
import { getRunningEntry, recordBlocks } from '@/server/tracking';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';

const NOW = new Date('2026-11-05T13:45:00Z'); // Thursday; 14:45 in Tunis
const DAY = '2026-11-05';

class FakeStore implements ObjectStore {
  objects = new Set<string>();
  deleted: string[] = [];
  failDeletes = false;
  async presignPut(key: string) {
    return { url: `https://store.test/put/${key}`, headers: {} };
  }
  async presignGet(key: string) {
    return `https://store.test/get/${key}`;
  }
  async head(key: string) {
    return this.objects.has(key) ? { bytes: 1 } : null;
  }
  async delete(key: string) {
    if (this.failDeletes) throw new Error('storage down');
    this.deleted.push(key);
    this.objects.delete(key);
  }
}

const iso = (s: string) => new Date(s).toISOString();

describe('deleting a screenshot', () => {
  let db: Db;
  let store: FakeStore;
  beforeEach(async () => {
    db = await createTestDb();
    store = new FakeStore();
    setObjectStoreForTests(store);
  });
  afterEach(async () => {
    setObjectStoreForTests(null);
    vi.restoreAllMocks();
    await closeDb(db);
  });

  async function setup() {
    const company = await insertCompany(db, { screenshotsPer10Min: 3, status: 'active' });
    const user = await insertUser(db);
    const membership = await insertMembership(db, company.id, user.id);
    const [project] = await db.insert(projects).values({ companyId: company.id, name: 'P' }).returning();
    const [task] = await db
      .insert(tasks)
      .values({ companyId: company.id, projectId: project!.id, name: 'T' })
      .returning();
    const viewer = viewerFor(membership, { companyStatus: 'active' });

    const entry = async (
      startedAt: string,
      endedAt: string | null,
      over: Partial<typeof timeEntries.$inferInsert> = {},
    ) => {
      const [row] = await db
        .insert(timeEntries)
        .values({
          id: randomUUID(),
          companyId: company.id,
          membershipId: membership.id,
          projectId: project!.id,
          taskId: null,
          startedAt: new Date(startedAt),
          endedAt: endedAt ? new Date(endedAt) : null,
          source: 'desktop',
          workDay: DAY,
          ...over,
        })
        .returning();
      return row!;
    };

    /** A registered screenshot of the block, with both objects in the store. */
    const shot = async (blockStart: string, takenAt?: string, m = membership) => {
      const id = randomUUID();
      const start = new Date(blockStart);
      const { key, thumbKey } = screenshotKeys(company.id, m.id, start, id);
      store.objects.add(key);
      store.objects.add(thumbKey);
      const [row] = await db
        .insert(screenshots)
        .values({
          id,
          companyId: company.id,
          membershipId: m.id,
          blockStart: start,
          takenAt: new Date(takenAt ?? start.getTime() + 3 * 60_000),
          storageKey: key,
          thumbKey,
        })
        .returning();
      return row!;
    };

    /** The slot's activity block for `entryId`, with one app. */
    const block = async (entryId: string, blockStart: string, m = membership) => {
      const start = new Date(blockStart);
      await db.insert(activityBlocks).values({
        companyId: company.id,
        membershipId: m.id,
        timeEntryId: entryId,
        blockStart: start,
        workDay: DAY,
        trackedSeconds: 600,
        activeSeconds: 300,
        keyboardSeconds: 200,
        mouseSeconds: 250,
        idleSeconds: 0,
      });
      await db.insert(appUsage).values({
        companyId: company.id,
        membershipId: m.id,
        blockStart: start,
        kind: 'app',
        name: 'Code',
        seconds: 300,
      });
    };

    return { company, user, membership, project: project!, task: task!, viewer, entry, shot, block };
  }

  const entriesOf = (membershipId: string) =>
    db
      .select()
      .from(timeEntries)
      .where(eq(timeEntries.membershipId, membershipId))
      .orderBy(asc(timeEntries.startedAt));
  const spans = (rows: Array<{ startedAt: Date | string; endedAt: Date | string | null }>) =>
    rows.map((r) => [
      new Date(r.startedAt).toISOString(),
      r.endedAt === null ? null : new Date(r.endedAt).toISOString(),
    ]);
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof AppError) return `${e.code}:${e.status}`;
      throw e;
    }
    return 'ok';
  };

  it('middle slot splits a closed entry', async () => {
    const { viewer, membership, entry, shot, task, project } = await setup();
    const e = await entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z', { taskId: task.id });
    const s = await shot('2026-11-05T09:20:00Z');

    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);

    expect(res.removedSeconds).toBe(600);
    expect(res.runningEntryId).toBeNull();
    expect(res.deletedEntryIds).toEqual([]);
    expect(spans(res.entries)).toEqual([
      [iso('2026-11-05T09:00:00Z'), iso('2026-11-05T09:20:00Z')],
      [iso('2026-11-05T09:30:00Z'), iso('2026-11-05T10:00:00Z')],
    ]);
    const [head, tail] = res.entries;
    expect(head!.id).toBe(e.id);
    expect(tail!.id).not.toBe(e.id);
    expect(tail).toMatchObject({ projectId: project.id, taskId: task.id, source: 'desktop', workDay: DAY });
    const rows = await entriesOf(membership.id);
    expect(spans(rows)).toEqual(spans(res.entries));
    expect(rows.map((r) => r.id)).toEqual([e.id, tail!.id]);
  });

  it('middle slot of a running entry yields a new running entry id', async () => {
    const { viewer, membership, entry, shot, task } = await setup();
    const e = await entry('2026-11-05T12:00:00Z', null, { taskId: task.id });
    const s = await shot('2026-11-05T13:20:00Z');

    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);

    expect(res.removedSeconds).toBe(600);
    expect(spans(res.entries)).toEqual([
      [iso('2026-11-05T12:00:00Z'), iso('2026-11-05T13:20:00Z')],
      [iso('2026-11-05T13:30:00Z'), null],
    ]);
    const tail = res.entries[1]!;
    expect(res.entries[0]!.id).toBe(e.id);
    expect(tail.id).not.toBe(e.id);
    expect(tail).toMatchObject({ taskId: task.id, source: 'desktop', workDay: DAY });
    expect(res.runningEntryId).toBe(tail.id);
    expect((await getRunningEntry(db, viewer))?.id).toBe(tail.id);
    const running = await db
      .select()
      .from(timeEntries)
      .where(and(eq(timeEntries.membershipId, membership.id), isNull(timeEntries.endedAt)));
    expect(running).toHaveLength(1);
  });

  it('slot at start trims startedAt', async () => {
    const { viewer, membership, entry, shot } = await setup();
    const e = await entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    const s = await shot('2026-11-05T09:00:00Z');
    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);
    expect(res.removedSeconds).toBe(600);
    expect(res.entries.map((x) => x.id)).toEqual([e.id]);
    expect(spans(await entriesOf(membership.id))).toEqual([
      [iso('2026-11-05T09:10:00Z'), iso('2026-11-05T10:00:00Z')],
    ]);
  });

  it('slot at start of a running entry keeps its id running; an entry starting mid-slot loses only its overlap', async () => {
    const { viewer, membership, entry, shot } = await setup();
    const e = await entry('2026-11-05T13:05:00Z', null);
    const s = await shot('2026-11-05T13:00:00Z', '2026-11-05T13:06:00Z');
    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);
    expect(res.removedSeconds).toBe(300);
    expect(res.runningEntryId).toBe(e.id);
    expect(spans(res.entries)).toEqual([[iso('2026-11-05T13:10:00Z'), null]]);
    expect(spans(await entriesOf(membership.id))).toEqual([[iso('2026-11-05T13:10:00Z'), null]]);
  });

  it('slot at end trims endedAt', async () => {
    const { viewer, membership, entry, shot } = await setup();
    const e = await entry('2026-11-05T09:00:00Z', '2026-11-05T09:55:00Z');
    const s = await shot('2026-11-05T09:50:00Z', '2026-11-05T09:51:00Z');
    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);
    expect(res.removedSeconds).toBe(300); // the entry only had 5 minutes of the slot
    expect(res.entries.map((x) => x.id)).toEqual([e.id]);
    expect(spans(await entriesOf(membership.id))).toEqual([
      [iso('2026-11-05T09:00:00Z'), iso('2026-11-05T09:50:00Z')],
    ]);
  });

  it('slot covering a 10-minute entry deletes it', async () => {
    const { viewer, membership, entry, shot, block } = await setup();
    const e = await entry('2026-11-05T09:20:00Z', '2026-11-05T09:30:00Z');
    await block(e.id, '2026-11-05T09:20:00Z');
    const s = await shot('2026-11-05T09:20:00Z');
    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);
    expect(res).toEqual({
      removedSeconds: 600,
      entries: [],
      deletedEntryIds: [e.id],
      runningEntryId: null,
    });
    expect(await entriesOf(membership.id)).toEqual([]);
    expect(await db.select().from(activityBlocks)).toEqual([]);
  });

  it('deletedEntryIds lists only the entries the cut removed whole', async () => {
    const { viewer, membership, entry, shot } = await setup();
    // a switch at 09:22 and another at 09:27: the middle entry lies inside the slot
    const first = await entry('2026-11-05T09:00:00Z', '2026-11-05T09:22:00Z');
    const middle = await entry('2026-11-05T09:22:00Z', '2026-11-05T09:27:00Z');
    const last = await entry('2026-11-05T09:27:00Z', null);
    const s = await shot('2026-11-05T09:20:00Z', '2026-11-05T09:24:00Z');

    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);

    expect(res.removedSeconds).toBe(600);
    expect(res.deletedEntryIds).toEqual([middle.id]);
    expect(res.entries.map((x) => [x.id, x.startedAt, x.endedAt])).toEqual([
      [first.id, iso('2026-11-05T09:00:00Z'), iso('2026-11-05T09:20:00Z')],
      [last.id, iso('2026-11-05T09:30:00Z'), null],
    ]);
    expect(res.runningEntryId).toBe(last.id);
    expect((await entriesOf(membership.id)).map((r) => r.id)).toEqual([first.id, last.id]);
  });

  it('block and its app usage are deleted, sibling screenshots marked deleted', async () => {
    const { viewer, entry, shot, block } = await setup();
    const e = await entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    for (const b of ['09:10', '09:20', '09:30']) await block(e.id, `2026-11-05T${b}:00Z`);
    const target = await shot('2026-11-05T09:20:00Z', '2026-11-05T09:21:00Z');
    const sibling = await shot('2026-11-05T09:20:00Z', '2026-11-05T09:27:00Z');
    const other = await shot('2026-11-05T09:30:00Z');

    await deleteOwnScreenshot(db, viewer, target.id, NOW);

    const blocks = await db.select().from(activityBlocks).orderBy(asc(activityBlocks.blockStart));
    expect(blocks.map((b) => b.blockStart.toISOString())).toEqual([
      iso('2026-11-05T09:10:00Z'),
      iso('2026-11-05T09:30:00Z'),
    ]);
    const apps = await db.select().from(appUsage).orderBy(asc(appUsage.blockStart));
    expect(apps.map((a) => a.blockStart.toISOString())).toEqual([
      iso('2026-11-05T09:10:00Z'),
      iso('2026-11-05T09:30:00Z'),
    ]);
    const shots = new Map((await db.select().from(screenshots)).map((r) => [r.id, r.deletedAt]));
    expect(shots.get(target.id)).toEqual(NOW);
    expect(shots.get(sibling.id)).toEqual(NOW);
    expect(shots.get(other.id)).toBeNull();
    // both objects of both deleted screenshots, after the commit; the other one stays
    expect([...store.deleted].sort()).toEqual(
      [target.storageKey, target.thumbKey, sibling.storageKey, sibling.thumbKey].sort(),
    );
    expect(store.objects).toEqual(new Set([other.storageKey, other.thumbKey]));
    // gone from the person's list; the time of the other block is still listed
    expect((await listOwnScreenshots(db, viewer, DAY, NOW)).map((x) => x.id)).toEqual([other.id]);
  });

  it("blocks after the slot move to the new entry; blocks before stay on the old one", async () => {
    const { viewer, entry, shot, block } = await setup();
    const e = await entry('2026-11-05T12:00:00Z', null);
    for (const b of ['12:50', '13:00', '13:10', '13:20', '13:30']) await block(e.id, `2026-11-05T${b}:00Z`);
    const s = await shot('2026-11-05T13:10:00Z');

    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);
    const tail = res.entries[1]!;
    expect(res.runningEntryId).toBe(tail.id);

    const blocks = await db.select().from(activityBlocks).orderBy(asc(activityBlocks.blockStart));
    expect(blocks.map((b) => [b.blockStart.toISOString(), b.timeEntryId])).toEqual([
      [iso('2026-11-05T12:50:00Z'), e.id],
      [iso('2026-11-05T13:00:00Z'), e.id],
      [iso('2026-11-05T13:20:00Z'), tail.id],
      [iso('2026-11-05T13:30:00Z'), tail.id],
    ]);
    // the board still sees every remaining block's activity
    const row = (await getBoard(db, viewer, { day: DAY, now: NOW })).rows[0]!;
    expect(row.activity).toBe(0.5);
    // and the device can keep uploading the slot in progress for the new running entry
    const up = await recordBlocks(
      db,
      viewer,
      [
        {
          entryId: tail.id,
          blockStart: '2026-11-05T13:40:00Z',
          trackedSeconds: 300,
          activeSeconds: 100,
          keyboardSeconds: 50,
          mouseSeconds: 50,
          idleSeconds: 0,
          apps: [],
        },
        {
          entryId: e.id,
          blockStart: '2026-11-05T13:10:00Z',
          trackedSeconds: 600,
          activeSeconds: 100,
          keyboardSeconds: 50,
          mouseSeconds: 50,
          idleSeconds: 0,
          apps: [],
        },
      ],
      NOW,
    );
    // a late upload of the deleted slot no longer meets any entry
    expect(up).toEqual({ accepted: 1, rejected: [{ index: 1, code: 'block_outside_entry' }] });
  });

  it('a slot shared by a project switch is removed from both entries', async () => {
    const { viewer, membership, entry, shot, block, company } = await setup();
    const [other] = await db.insert(projects).values({ companyId: company.id, name: 'Q' }).returning();
    const first = await entry('2026-11-05T09:00:00Z', '2026-11-05T09:24:00Z');
    const second = await entry('2026-11-05T09:24:00Z', '2026-11-05T10:00:00Z', { projectId: other!.id });
    await block(second.id, '2026-11-05T09:20:00Z'); // the whole slot, for the entry at its end
    const s = await shot('2026-11-05T09:20:00Z', '2026-11-05T09:22:00Z'); // taken on the first

    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);

    expect(res.removedSeconds).toBe(600);
    expect(res.entries.map((x) => [x.id, x.startedAt, x.endedAt])).toEqual([
      [first.id, iso('2026-11-05T09:00:00Z'), iso('2026-11-05T09:20:00Z')],
      [second.id, iso('2026-11-05T09:30:00Z'), iso('2026-11-05T10:00:00Z')],
    ]);
    expect(spans(await entriesOf(membership.id))).toEqual(spans(res.entries));
    expect(await db.select().from(activityBlocks)).toEqual([]);
  });

  it("a slot shared with yesterday's entry only loses today's part", async () => {
    const { viewer, membership, entry, shot } = await setup();
    // a switch at 00:03 in Tunis (23:03Z): the first entry is Wednesday's, the second Thursday's
    const first = await entry('2026-11-04T22:00:00Z', '2026-11-04T23:03:00Z', { workDay: '2026-11-04' });
    const second = await entry('2026-11-04T23:03:00Z', '2026-11-05T00:00:00Z');
    const s = await shot('2026-11-04T23:00:00Z', '2026-11-04T23:05:00Z'); // taken on Thursday's
    const todaySibling = await shot('2026-11-04T23:00:00Z', '2026-11-04T23:08:00Z');
    const yesterdaySibling = await shot('2026-11-04T23:00:00Z', '2026-11-04T23:01:00Z');

    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);

    expect(res.removedSeconds).toBe(420);
    expect(res.entries.map((x) => x.id)).toEqual([second.id]);
    expect((await entriesOf(membership.id)).map((r) => [r.id, ...spans([r])[0]!])).toEqual([
      [first.id, iso('2026-11-04T22:00:00Z'), iso('2026-11-04T23:03:00Z')],
      [second.id, iso('2026-11-04T23:10:00Z'), iso('2026-11-05T00:00:00Z')],
    ]);
    // the sibling of Wednesday's (locked) day stays, with its objects; Thursday's goes
    const shots = new Map((await db.select().from(screenshots)).map((r) => [r.id, r.deletedAt]));
    expect(shots.get(s.id)).toEqual(NOW);
    expect(shots.get(todaySibling.id)).toEqual(NOW);
    expect(shots.get(yesterdaySibling.id)).toBeNull();
    expect([...store.deleted].sort()).toEqual(
      [s.storageKey, s.thumbKey, todaySibling.storageKey, todaySibling.thumbKey].sort(),
    );
    const wednesday = await listOwnScreenshots(db, viewer, '2026-11-04', NOW);
    expect(wednesday.map((x) => [x.id, x.deletable])).toEqual([[yesterdaySibling.id, false]]);
  });

  it('open block → 409 screenshot_block_open', async () => {
    const { viewer, membership, entry, shot } = await setup();
    await entry('2026-11-05T12:00:00Z', null);
    const s = await shot('2026-11-05T13:40:00Z', '2026-11-05T13:41:00Z');
    expect(await code(deleteOwnScreenshot(db, viewer, s.id, NOW))).toBe('screenshot_block_open:409');
    const before = new Date('2026-11-05T13:49:59.999Z');
    expect(await code(deleteOwnScreenshot(db, viewer, s.id, before))).toBe('screenshot_block_open:409');
    expect(spans(await entriesOf(membership.id))).toEqual([[iso('2026-11-05T12:00:00Z'), null]]);
    expect((await db.select().from(screenshots))[0]!.deletedAt).toBeNull();
    // the block ends at 13:50 exactly
    const res = await deleteOwnScreenshot(db, viewer, s.id, new Date('2026-11-05T13:50:00Z'));
    expect(res.removedSeconds).toBe(600);
  });

  it("yesterday's screenshot → 409 screenshot_locked", async () => {
    const { viewer, membership, entry, shot, block } = await setup();
    const e = await entry('2026-11-04T08:00:00Z', '2026-11-04T09:00:00Z', { workDay: '2026-11-04' });
    await block(e.id, '2026-11-04T08:10:00Z');
    const s = await shot('2026-11-04T08:10:00Z');
    expect(await code(deleteOwnScreenshot(db, viewer, s.id, NOW))).toBe('screenshot_locked:409');
    expect(spans(await entriesOf(membership.id))).toEqual([
      [iso('2026-11-04T08:00:00Z'), iso('2026-11-04T09:00:00Z')],
    ]);
    expect(await db.select().from(activityBlocks)).toHaveLength(1);
    expect(await db.select().from(appUsage)).toHaveLength(1);
    expect((await db.select().from(screenshots))[0]!.deletedAt).toBeNull();
    expect(store.deleted).toEqual([]);
    expect(await db.select().from(auditLog)).toEqual([]);
  });

  it('night shift: a screenshot taken after midnight on the current shift is deletable', async () => {
    const { viewer, membership, entry, shot, company } = await setup();
    // 22:00–06:00 every day in Tunis (UTC+1): the shift of Wednesday 11-04 runs 21:00Z–05:00Z
    await db.insert(schedules).values({
      companyId: company.id,
      scope: 'member',
      membershipId: membership.id,
      weekdays: [1, 2, 3, 4, 5, 6, 7],
      startMinute: 22 * 60,
      endMinute: 6 * 60,
    });
    const e = await entry('2026-11-04T21:00:00Z', null, { workDay: '2026-11-04' });
    // 01:13 on Thursday in Tunis, still Wednesday's shift
    const s = await shot('2026-11-05T00:10:00Z', '2026-11-05T00:13:00Z');
    const now = new Date('2026-11-05T02:00:00Z');

    expect((await listOwnScreenshots(db, viewer, '2026-11-04', now)).map((x) => x.deletable)).toEqual([
      true,
    ]);
    const res = await deleteOwnScreenshot(db, viewer, s.id, now);
    expect(res.removedSeconds).toBe(600);
    expect(res.entries.map((x) => [x.startedAt, x.endedAt, x.workDay])).toEqual([
      [iso('2026-11-04T21:00:00Z'), iso('2026-11-05T00:10:00Z'), '2026-11-04'],
      [iso('2026-11-05T00:20:00Z'), null, '2026-11-04'],
    ]);
    expect(res.runningEntryId).not.toBe(e.id);
    // the next morning, the shift is over and that day is locked
    const later = await shot('2026-11-05T01:00:00Z');
    expect(await code(deleteOwnScreenshot(db, viewer, later.id, new Date('2026-11-05T12:00:00Z')))).toBe(
      'screenshot_locked:409',
    );
  });

  it("the board's workedSeconds drops by 600 after deletion", async () => {
    const { viewer, entry, shot, block } = await setup();
    const e = await entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    const running = await entry('2026-11-05T12:00:00Z', null);
    await block(e.id, '2026-11-05T09:30:00Z');
    await block(running.id, '2026-11-05T12:30:00Z');
    const s = await shot('2026-11-05T09:30:00Z');
    const worked = async () =>
      (await getBoard(db, viewer, { day: DAY, now: NOW })).rows[0]!.workedSeconds;

    const before = await worked();
    expect(before).toBe(3600 + 6300);
    await deleteOwnScreenshot(db, viewer, s.id, NOW);
    expect(await worked()).toBe(before - 600);

    const t = await shot('2026-11-05T12:30:00Z');
    await deleteOwnScreenshot(db, viewer, t.id, NOW);
    expect(await worked()).toBe(before - 1200);
  });

  it('audit row written', async () => {
    const { viewer, entry, shot, company } = await setup();
    await entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    const s = await shot('2026-11-05T09:20:00Z');
    await deleteOwnScreenshot(db, viewer, s.id, NOW);
    const rows = await db.select().from(auditLog);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: company.id,
      actorUserId: viewer.userId,
      action: 'screenshot.deleted',
      targetType: 'screenshot',
      targetId: s.id,
      meta: { blockStart: iso('2026-11-05T09:20:00Z'), removedSeconds: 600 },
    });
  });

  it("someone else's, an unknown or an already deleted screenshot → not_found", async () => {
    const a = await setup();
    await a.entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    const mine = await a.shot('2026-11-05T09:20:00Z');
    // a colleague in the same company
    const colleague = await insertMembership(db, a.company.id, (await insertUser(db)).id);
    const theirs = await a.shot('2026-11-05T09:20:00Z', undefined, colleague);
    // someone in another company
    const b = await setup();
    await b.entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    const foreign = await b.shot('2026-11-05T09:40:00Z');

    expect(await code(deleteOwnScreenshot(db, a.viewer, theirs.id, NOW))).toBe('not_found:404');
    expect(await code(deleteOwnScreenshot(db, a.viewer, foreign.id, NOW))).toBe('not_found:404');
    expect(await code(deleteOwnScreenshot(db, a.viewer, randomUUID(), NOW))).toBe('not_found:404');
    expect(await code(deleteOwnScreenshot(db, a.viewer, 'not-an-id', NOW))).toBe('validation:422');
    await deleteOwnScreenshot(db, a.viewer, mine.id.toUpperCase(), NOW);
    expect(await code(deleteOwnScreenshot(db, a.viewer, mine.id, NOW))).toBe('not_found:404');
    // nothing of the others changed
    const live = await db.select().from(screenshots).where(isNull(screenshots.deletedAt));
    expect(live.map((r) => r.id).sort()).toEqual([theirs.id, foreign.id].sort());
    expect(spans(await entriesOf(b.membership.id))).toEqual([
      [iso('2026-11-05T09:00:00Z'), iso('2026-11-05T10:00:00Z')],
    ]);
  });

  it('two deletions in the same block at once remove the slot once', async () => {
    const { viewer, membership, entry, shot } = await setup();
    await entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    const one = await shot('2026-11-05T09:20:00Z', '2026-11-05T09:21:00Z');
    const two = await shot('2026-11-05T09:20:00Z', '2026-11-05T09:25:00Z');
    const results = await Promise.all(
      [one, two].map((s) => code(deleteOwnScreenshot(db, viewer, s.id, NOW))),
    );
    expect(results.sort()).toEqual(['not_found:404', 'ok']);
    expect(spans(await entriesOf(membership.id))).toEqual([
      [iso('2026-11-05T09:00:00Z'), iso('2026-11-05T09:20:00Z')],
      [iso('2026-11-05T09:30:00Z'), iso('2026-11-05T10:00:00Z')],
    ]);
  });

  it('with no entry left in the slot, the screenshot is still deleted and nothing is removed', async () => {
    const { viewer, entry, shot } = await setup();
    await entry('2026-11-05T09:00:00Z', '2026-11-05T09:15:00Z');
    const s = await shot('2026-11-05T09:30:00Z');
    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);
    expect(res).toEqual({ removedSeconds: 0, entries: [], deletedEntryIds: [], runningEntryId: null });
    expect((await db.select().from(screenshots))[0]!.deletedAt).toEqual(NOW);
    expect(store.objects.size).toBe(0);
  });

  it('a storage failure is logged and the screenshot stays deleted', async () => {
    const { viewer, entry, shot } = await setup();
    await entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    const s = await shot('2026-11-05T09:20:00Z');
    store.failDeletes = true;
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await deleteOwnScreenshot(db, viewer, s.id, NOW);
    expect(res.removedSeconds).toBe(600);
    expect(log).toHaveBeenCalled();
    expect((await db.select().from(screenshots))[0]!.deletedAt).toEqual(NOW);
  });

  it('a read-only company may still delete its people’s screenshots', async () => {
    const { viewer, entry, shot, company } = await setup();
    await db.update(companies).set({ status: 'read_only' }).where(eq(companies.id, company.id));
    await entry('2026-11-05T09:00:00Z', '2026-11-05T10:00:00Z');
    const s = await shot('2026-11-05T09:20:00Z');
    const res = await deleteOwnScreenshot(db, { ...viewer, companyStatus: 'read_only' }, s.id, NOW);
    expect(res.removedSeconds).toBe(600);
  });
});
