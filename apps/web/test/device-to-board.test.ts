import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BlockUpload, EntryUpsert } from '@quart/shared';
import { hashPassword } from '@/server/auth/password';
import { viewerFromToken } from '@/server/auth/viewer';
import { getBoard } from '@/server/board';
import { closeDb, type Db } from '@/server/db/client';
import { projects } from '@/server/db/schema';
import { deviceLogin, recordBlocks, upsertEntry } from '@/server/tracking';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';

const PASSWORD = 'pw-12345-abc';
const MIN = 60_000;
const at = (iso: string) => new Date(iso);

/** What the desktop app does, through the services behind /api/v1, as the owner then sees it. */
describe('device API to Today board', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  it('device login, a timer, its blocks: the row, its segments, hours and activity', async () => {
    const company = await insertCompany(db, { timezone: 'Africa/Tunis' });
    const owner = await insertMembership(db, company.id, (await insertUser(db, { name: 'Olive Owner' })).id, 'owner');
    const sara = await insertMembership(
      db,
      company.id,
      (
        await insertUser(db, {
          email: 'sara@example.com',
          name: 'Sara Mansour',
          passwordHash: await hashPassword(PASSWORD),
        })
      ).id,
      'employee',
    );
    await db.insert(projects).values({ companyId: company.id, name: 'Website' });

    // The desktop app signs in at 09:00 Tunis time and starts the timer on the first project.
    const t0 = at('2026-11-05T08:00:05Z');
    const { token, me } = await deviceLogin(
      db,
      { email: 'sara@example.com', password: PASSWORD, deviceName: 'Sara laptop', platform: 'windows' },
      t0,
    );
    const device = (await viewerFromToken(db, token, t0, { kind: 'device' }))!;
    expect(device.membershipId).toBe(sara.id);
    const id = randomUUID();
    const running: EntryUpsert = {
      projectId: me.projects[0]!.id,
      taskId: null,
      startedAt: '2026-11-05T08:00:00Z',
      endedAt: null,
      source: 'desktop',
    };
    expect((await upsertEntry(db, device, id, running, t0)).workDay).toBe('2026-11-05');

    // An hour of blocks: 80 % active, except 08:30, mostly idle.
    const blocks: BlockUpload[] = Array.from({ length: 6 }, (_, i) => {
      const idle = i === 3;
      return {
        entryId: id,
        blockStart: new Date(Date.parse('2026-11-05T08:00:00Z') + i * 10 * MIN).toISOString(),
        trackedSeconds: 600,
        activeSeconds: idle ? 100 : 480,
        keyboardSeconds: idle ? 20 : 200,
        mouseSeconds: idle ? 90 : 450,
        idleSeconds: idle ? 400 : 0,
        apps: [{ kind: 'app', name: 'Figma', seconds: 600 }],
      };
    });
    const t1 = at('2026-11-05T09:00:00Z');
    expect(await recordBlocks(db, device, blocks, t1)).toEqual({ accepted: 6, rejected: [] });

    const ownerView = viewerFor(owner);
    const live = (await getBoard(db, ownerView, { now: t1 })).rows.find((r) => r.membershipId === sara.id)!;
    expect(live.status).toBe('working');
    expect(live.workedSeconds).toBe(3600);

    // Stopped at 10:00 Tunis time; the board half an hour later.
    await upsertEntry(db, device, id, { ...running, endedAt: '2026-11-05T09:00:00Z' }, at('2026-11-05T09:00:03Z'));
    const board = await getBoard(db, ownerView, { now: at('2026-11-05T09:30:00Z') });
    const row = board.rows.find((r) => r.membershipId === sara.id)!;
    expect(row).toMatchObject({
      name: 'Sara Mansour',
      status: 'stopped',
      stoppedAt: '2026-11-05T09:00:00.000Z',
      workedSeconds: 3600,
    });
    expect(row.segments).toEqual([
      { start: '2026-11-05T08:00:00.000Z', end: '2026-11-05T08:30:00.000Z', kind: 'work' },
      { start: '2026-11-05T08:30:00.000Z', end: '2026-11-05T08:40:00.000Z', kind: 'idle' },
      { start: '2026-11-05T08:40:00.000Z', end: '2026-11-05T09:00:00.000Z', kind: 'work' },
    ]);
    expect(row.activity).toBeCloseTo((5 * 480 + 100) / 3600, 10);
    expect(board.counts.stopped).toBe(1);
  });
});
