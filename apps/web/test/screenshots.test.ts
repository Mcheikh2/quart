import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ScreenshotRegisterRequest, ScreenshotUploadRequest } from '@quart/shared';
import { closeDb, type Db } from '@/server/db/client';
import { companies, projects, screenshots, timeEntries, users } from '@/server/db/schema';
import { setCompanyStatus } from '@/server/company-lifecycle';
import { AppError } from '@/server/errors';
import {
  getOwnSummary,
  listOwnScreenshots,
  registerScreenshot,
  requestScreenshotUpload,
  screenshotKeys,
} from '@/server/screenshots';
import { setObjectStoreForTests, type ObjectStore } from '@/server/storage/object-store';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';

const NOW = new Date('2026-11-05T13:45:00Z'); // Thursday
const BLOCK = '2026-11-05T13:20:00.000Z';
const TAKEN = '2026-11-05T13:27:10.000Z';

class FakeStore implements ObjectStore {
  objects = new Map<string, number>();
  puts: Array<{ key: string; expiresInSeconds: number; maxBytes: number }> = [];
  gets: Array<{ key: string; expiresInSeconds: number }> = [];
  async presignPut(
    key: string,
    opts: { contentType: 'image/webp'; maxBytes: number; expiresInSeconds: number },
  ) {
    this.puts.push({ key, expiresInSeconds: opts.expiresInSeconds, maxBytes: opts.maxBytes });
    return { url: `https://store.test/put/${key}`, headers: { 'Content-Type': 'image/webp' } };
  }
  async presignGet(key: string, expiresInSeconds: number) {
    this.gets.push({ key, expiresInSeconds });
    return `https://store.test/get/${key}`;
  }
  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes === undefined ? null : { bytes };
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
}

describe('screenshots', () => {
  let db: Db;
  let store: FakeStore;
  beforeEach(async () => {
    db = await createTestDb();
    store = new FakeStore();
    setObjectStoreForTests(store);
  });
  afterEach(async () => {
    setObjectStoreForTests(null);
    await closeDb(db);
  });

  async function setup(over: Partial<typeof companies.$inferInsert> = {}) {
    const company = await insertCompany(db, { screenshotsPer10Min: 3, status: 'active', ...over });
    const user = await insertUser(db);
    const membership = await insertMembership(db, company.id, user.id);
    const [project] = await db.insert(projects).values({ companyId: company.id, name: 'P' }).returning();
    const viewer = viewerFor(membership, { companyStatus: company.status });
    const entry = (
      startedAt: string,
      endedAt: string | null,
      workDay = startedAt.slice(0, 10),
      m = membership,
    ) =>
      db.insert(timeEntries).values({
        id: randomUUID(),
        companyId: company.id,
        membershipId: m.id,
        projectId: project!.id,
        taskId: null,
        startedAt: new Date(startedAt),
        endedAt: endedAt ? new Date(endedAt) : null,
        source: 'desktop',
        workDay,
      });
    await entry('2026-11-05T12:00:00Z', null);
    return { company, user, membership, project: project!, viewer, entry };
  }

  const upReq = (over: Partial<ScreenshotUploadRequest> = {}): ScreenshotUploadRequest => ({
    screenshotId: randomUUID(),
    blockStart: BLOCK,
    takenAt: TAKEN,
    bytes: 100_000,
    thumbBytes: 10_000,
    ...over,
  });
  const regOf = (r: ScreenshotUploadRequest, blurred = false): ScreenshotRegisterRequest => ({
    screenshotId: r.screenshotId,
    blockStart: r.blockStart,
    takenAt: r.takenAt,
    blurred,
  });
  const keysOf = (v: { companyId: string; membershipId: string }, r: ScreenshotUploadRequest) =>
    screenshotKeys(v.companyId, v.membershipId, new Date(r.blockStart), r.screenshotId);
  async function fullFlow(
    viewer: ReturnType<typeof viewerFor>,
    over: Partial<ScreenshotUploadRequest> = {},
  ) {
    const r = upReq(over);
    await requestScreenshotUpload(db, viewer, r, NOW);
    const { key, thumbKey } = keysOf(viewer, r);
    store.objects.set(key, r.bytes);
    store.objects.set(thumbKey, r.thumbBytes);
    return { r, dto: await registerScreenshot(db, viewer, regOf(r), NOW) };
  }
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof AppError) return `${e.code}:${e.status}`;
      throw e;
    }
    return 'ok';
  };

  it('screenshotKeys uses compact UTC block start', () => {
    const c = randomUUID();
    const m = randomUUID();
    const s = randomUUID();
    expect(screenshotKeys(c, m, new Date(BLOCK), s)).toEqual({
      key: `${c}/${m}/20261105T1320Z/${s}.webp`,
      thumbKey: `${c}/${m}/20261105T1320Z/${s}-thumb.webp`,
    });
  });

  it('upload-url then PUT then register stores a row with server-derived keys', async () => {
    const { viewer } = await setup();
    const r = upReq();
    const up = await requestScreenshotUpload(db, viewer, r, NOW);
    const { key, thumbKey } = keysOf(viewer, r);
    expect(up.upload.url).toContain(key);
    expect(up.thumbUpload.url).toContain(thumbKey);
    expect(store.puts).toEqual([
      { key, expiresInSeconds: 600, maxBytes: 2_000_000 },
      { key: thumbKey, expiresInSeconds: 600, maxBytes: 200_000 },
    ]);
    store.objects.set(key, r.bytes);
    store.objects.set(thumbKey, r.thumbBytes);
    const dto = await registerScreenshot(db, viewer, regOf(r, true), NOW);
    expect(dto).toEqual({
      id: r.screenshotId,
      blockStart: BLOCK,
      takenAt: TAKEN,
      blurred: true,
      thumbUrl: `https://store.test/get/${thumbKey}`,
      deletable: true, // current work day, and the 13:20 block ended at 13:30
    });
    const [row] = await db.select().from(screenshots);
    expect(row).toMatchObject({
      id: r.screenshotId,
      companyId: viewer.companyId,
      membershipId: viewer.membershipId,
      storageKey: key,
      thumbKey,
      blurred: true,
      deletedAt: null,
    });
    expect(row!.blockStart.toISOString()).toBe(BLOCK);
    expect(row!.takenAt.toISOString()).toBe(TAKEN);
  });

  it('upload-url for a registered id never returns upload links', async () => {
    const { viewer } = await setup();
    const { r } = await fullFlow(viewer);
    store.puts.length = 0;
    expect(await code(requestScreenshotUpload(db, viewer, r, NOW))).toBe('screenshot_registered:409');
    // another payload for the same id: validation, and still no links
    const other = { ...r, blockStart: '2026-11-05T13:30:00.000Z', takenAt: '2026-11-05T13:31:00.000Z' };
    expect(await code(requestScreenshotUpload(db, viewer, other, NOW))).toBe('validation:422');
    expect(await code(requestScreenshotUpload(db, viewer, { ...r, takenAt: '2026-11-05T13:28:00.000Z' }, NOW))).toBe('validation:422');
    // a soft-deleted id
    await db.update(screenshots).set({ deletedAt: NOW }).where(eq(screenshots.id, r.screenshotId));
    expect(await code(requestScreenshotUpload(db, viewer, r, NOW))).toBe('validation:422');
    expect(store.puts).toEqual([]);
  });

  it('a running entry extends to now plus the clock skew', async () => {
    const { viewer } = await setup();
    const ok = upReq({ blockStart: '2026-11-05T13:40:00.000Z', takenAt: '2026-11-05T13:47:00.000Z' });
    expect(await code(requestScreenshotUpload(db, viewer, ok, NOW))).toBe('ok');
    const late = upReq({ blockStart: '2026-11-05T13:50:00.000Z', takenAt: '2026-11-05T13:51:00.000Z' });
    expect(await code(requestScreenshotUpload(db, viewer, late, NOW))).toBe('validation:422');
  });

  it('register is idempotent', async () => {
    const { viewer } = await setup();
    const { r, dto } = await fullFlow(viewer);
    expect(await registerScreenshot(db, viewer, regOf(r), NOW)).toEqual(dto);
    expect(await db.select().from(screenshots)).toHaveLength(1);
    // the same id with another payload is refused
    expect(await code(registerScreenshot(db, viewer, { ...regOf(r), blurred: true }, NOW))).toBe(
      'validation:422',
    );
  });

  it('register before upload → validation', async () => {
    const { viewer } = await setup();
    const r = upReq();
    expect(await code(registerScreenshot(db, viewer, regOf(r), NOW))).toBe('validation:422');
    const { key, thumbKey } = keysOf(viewer, r);
    store.objects.set(key, 0);
    store.objects.set(thumbKey, 10);
    expect(await code(registerScreenshot(db, viewer, regOf(r), NOW))).toBe('validation:422');
    store.objects.set(key, 2_000_001);
    expect(await code(registerScreenshot(db, viewer, regOf(r), NOW))).toBe('validation:422');
    store.objects.set(key, 5);
    store.objects.set(thumbKey, 200_001);
    expect(await code(registerScreenshot(db, viewer, regOf(r), NOW))).toBe('validation:422');
    expect(await db.select().from(screenshots)).toHaveLength(0);
  });

  it('screenshots disabled → 403 screenshots_disabled', async () => {
    const { viewer } = await setup({ screenshotsPer10Min: 0 });
    expect(await code(requestScreenshotUpload(db, viewer, upReq(), NOW))).toBe(
      'screenshots_disabled:403',
    );
    expect(await code(registerScreenshot(db, viewer, regOf(upReq()), NOW))).toBe(
      'screenshots_disabled:403',
    );
  });

  it('while the company blurs screenshots, an unblurred one is refused before upload and at register', async () => {
    const { viewer, company } = await setup({ blurScreenshots: true });
    // Not blurred, or not saying so: no upload links, so the image never reaches storage.
    expect(await code(requestScreenshotUpload(db, viewer, upReq({ blurred: false }), NOW))).toBe('validation:422');
    expect(await code(requestScreenshotUpload(db, viewer, upReq(), NOW))).toBe('validation:422');
    expect(store.puts).toEqual([]);
    const r = upReq({ blurred: true });
    expect(await code(requestScreenshotUpload(db, viewer, r, NOW))).toBe('ok');
    const k = keysOf(viewer, r);
    store.objects.set(k.key, r.bytes);
    store.objects.set(k.thumbKey, r.thumbBytes);
    // Links handed out before the company turned blurring on: register refuses too.
    expect(await code(registerScreenshot(db, viewer, regOf(r, false), NOW))).toBe('validation:422');
    expect(await code(registerScreenshot(db, viewer, regOf(r, true), NOW))).toBe('ok');
    expect(await db.select().from(screenshots)).toHaveLength(1);

    // Blurring off: an unblurred one is fine.
    await db.update(companies).set({ blurScreenshots: false }).where(eq(companies.id, company.id));
    expect(await code(fullFlow(viewer, { blurred: false }))).toBe('ok');
  });

  it('fourth screenshot in a block with setting 3 → 409 screenshot_limit', async () => {
    const { viewer } = await setup();
    for (let i = 0; i < 3; i++) await fullFlow(viewer);
    expect(await code(requestScreenshotUpload(db, viewer, upReq(), NOW))).toBe('screenshot_limit:409');
    const r = upReq();
    const k = keysOf(viewer, r);
    store.objects.set(k.key, 1);
    store.objects.set(k.thumbKey, 1);
    expect(await code(registerScreenshot(db, viewer, regOf(r), NOW))).toBe('screenshot_limit:409');
    // a deleted one frees a slot
    await db.update(screenshots).set({ deletedAt: NOW });
    expect(await code(requestScreenshotUpload(db, viewer, upReq(), NOW))).toBe('ok');
  });

  it('parallel registrations cannot exceed the limit', async () => {
    const { viewer } = await setup({ screenshotsPer10Min: 1 });
    const results = await Promise.all(
      [1, 2, 3].map(() => {
        const r = upReq();
        const k = keysOf(viewer, r);
        store.objects.set(k.key, 1);
        store.objects.set(k.thumbKey, 1);
        return code(registerScreenshot(db, viewer, regOf(r), NOW));
      }),
    );
    expect(results.filter((x) => x === 'ok')).toHaveLength(1);
    expect(await db.select().from(screenshots)).toHaveLength(1);
  });

  it('takenAt outside any entry (or the block, grid, future) → validation', async () => {
    const { viewer } = await setup();
    const bad = [
      { blockStart: '2026-11-05T11:00:00.000Z', takenAt: '2026-11-05T11:03:00.000Z' }, // before the entry
      { takenAt: '2026-11-05T13:30:00.000Z' }, // block end is exclusive
      { takenAt: '2026-11-05T13:19:59.000Z' },
      { blockStart: '2026-11-05T13:21:00.000Z', takenAt: '2026-11-05T13:22:00.000Z' }, // off grid
      { blockStart: '2026-11-05T13:50:00.000Z', takenAt: '2026-11-05T13:52:00.000Z' }, // after now
      { bytes: 2_000_001 },
      { thumbBytes: 0 },
    ];
    for (const o of bad) {
      expect(await code(requestScreenshotUpload(db, viewer, upReq(o), NOW))).toBe('validation:422');
    }
  });

  it('takenAt inside a closed entry counts, end exclusive', async () => {
    const { viewer, entry } = await setup();
    await entry('2026-11-05T08:00:00Z', '2026-11-05T08:15:00Z');
    const ok = upReq({ blockStart: '2026-11-05T08:10:00.000Z', takenAt: '2026-11-05T08:14:59.000Z' });
    expect(await code(requestScreenshotUpload(db, viewer, ok, NOW))).toBe('ok');
    const end = upReq({ blockStart: '2026-11-05T08:10:00.000Z', takenAt: '2026-11-05T08:15:00.000Z' });
    expect(await code(requestScreenshotUpload(db, viewer, end, NOW))).toBe('validation:422');
  });

  it("another member's screenshotId collision → not_found", async () => {
    const a = await setup();
    const { r } = await fullFlow(a.viewer);
    const user2 = await insertUser(db);
    const m2 = await insertMembership(db, a.company.id, user2.id);
    await a.entry('2026-11-05T12:00:00Z', null, '2026-11-05', m2);
    const v2 = viewerFor(m2, { companyStatus: 'active' });
    expect(await code(requestScreenshotUpload(db, v2, r, NOW))).toBe('not_found:404');
    expect(await code(registerScreenshot(db, v2, regOf(r), NOW))).toBe('not_found:404');
  });

  it('read-only company → 403', async () => {
    const { viewer } = await setup({ status: 'read_only' });
    expect(await code(requestScreenshotUpload(db, viewer, upReq(), NOW))).toBe(
      'company_read_only:403',
    );
    expect(await code(registerScreenshot(db, viewer, regOf(upReq()), NOW))).toBe(
      'company_read_only:403',
    );
  });

  it('a screenshot taken before the change can still be requested and registered', async () => {
    // The timer runs from 12:00; the seller suspends the company at 13:35 (closing it there),
    // and the laptop, offline since 13:00, sends its queue at 13:45. The company blurs.
    const { viewer, company } = await setup({ blurScreenshots: true });
    const T = new Date('2026-11-05T13:35:00Z');
    const seller = await insertUser(db, { isSuperAdmin: true });
    await setCompanyStatus(db, { companyId: company.id, status: 'suspended', actorUserId: seller.id, now: T });
    const frozen = { ...viewer, companyStatus: 'suspended' as const, companyStatusChangedAt: T };

    // Block 13:20 ends at 13:30, before the change: the whole flow works, blurred as the company asks.
    const before = upReq({ blurred: true });
    expect(await code(requestScreenshotUpload(db, frozen, upReq({ blurred: false }), NOW))).toBe('validation:422');
    expect(await code(requestScreenshotUpload(db, frozen, before, NOW))).toBe('ok');
    const k = keysOf(frozen, before);
    store.objects.set(k.key, before.bytes);
    store.objects.set(k.thumbKey, before.thumbBytes);
    expect(await code(registerScreenshot(db, frozen, regOf(before, false), NOW))).toBe('validation:422');
    const dto = await registerScreenshot(db, frozen, regOf(before, true), NOW);
    expect(dto).toMatchObject({ id: before.screenshotId, blockStart: BLOCK, takenAt: TAKEN, blurred: true });
    // a retry of the registration answers the same
    expect(await registerScreenshot(db, frozen, regOf(before, true), NOW)).toMatchObject({ id: dto.id });

    // Block 13:30 ends at 13:40, after the change, even for a shot taken at 13:31.
    const straddling = upReq({
      blockStart: '2026-11-05T13:30:00.000Z',
      takenAt: '2026-11-05T13:31:00.000Z',
      blurred: true,
    });
    expect(await code(requestScreenshotUpload(db, frozen, straddling, NOW))).toBe('company_read_only:403');
    expect(await code(registerScreenshot(db, frozen, regOf(straddling, true), NOW))).toBe('company_read_only:403');
    // And one taken after the change.
    const after = upReq({ blockStart: '2026-11-05T13:40:00.000Z', takenAt: '2026-11-05T13:41:00.000Z', blurred: true });
    expect(await code(requestScreenshotUpload(db, frozen, after, NOW))).toBe('company_read_only:403');
    expect((await db.select().from(screenshots)).map((s) => s.id)).toEqual([before.screenshotId]);
  });

  it('list returns only own, non-deleted, for the day, with deletable flags', async () => {
    const { viewer, entry, company } = await setup();
    const ended = await fullFlow(viewer);
    const running = await fullFlow(viewer, {
      blockStart: '2026-11-05T13:40:00.000Z',
      takenAt: '2026-11-05T13:42:00.000Z',
    });
    await entry('2026-11-04T08:00:00Z', '2026-11-04T09:00:00Z');
    const old = await fullFlow(viewer, {
      blockStart: '2026-11-04T08:10:00.000Z',
      takenAt: '2026-11-04T08:12:00.000Z',
    });
    const gone = await fullFlow(viewer);
    await db.update(screenshots).set({ deletedAt: NOW }).where(eq(screenshots.id, gone.r.screenshotId));
    const user2 = await insertUser(db);
    const m2 = await insertMembership(db, company.id, user2.id);
    await entry('2026-11-05T12:00:00Z', null, '2026-11-05', m2);
    await fullFlow(viewerFor(m2, { companyStatus: 'active' }));

    const today = await listOwnScreenshots(db, viewer, '2026-11-05', NOW);
    expect(today.map((s) => [s.id, s.deletable])).toEqual([
      [ended.r.screenshotId, true],
      [running.r.screenshotId, false],
    ]);
    expect(store.gets.at(-1)!.expiresInSeconds).toBe(300);
    const yesterday = await listOwnScreenshots(db, viewer, '2026-11-04', NOW);
    expect(yesterday.map((s) => [s.id, s.deletable])).toEqual([[old.r.screenshotId, false]]);
    expect(await code(listOwnScreenshots(db, viewer, 'nope', NOW))).toBe('validation:422');
  });

  it("own summary sums today and the ISO week in the member's time zone", async () => {
    const { viewer, entry, membership } = await setup();
    await db.update(users).set({ timezone: 'Pacific/Auckland' }).where(eq(users.id, membership.userId));
    // Auckland is UTC+13 in November: NOW is Fri 2026-11-06 02:45 local; the ISO week is 11-02..11-08
    const v = { ...viewer, timezone: 'Pacific/Auckland' };
    await db.delete(timeEntries);
    await entry('2026-11-04T20:00:00Z', '2026-11-04T21:00:00Z', '2026-11-05'); // 1 h on Thursday
    await entry('2026-10-31T20:00:00Z', '2026-10-31T22:00:00Z', '2026-11-01'); // the Sunday before
    await entry('2026-11-05T12:30:00Z', '2026-11-05T13:00:00Z', '2026-11-06'); // 30 min today
    await entry('2026-11-05T13:15:00Z', null, '2026-11-06'); // running, 30 min
    const s = await getOwnSummary(db, v, NOW);
    expect(s.today.workDay).toBe('2026-11-06');
    expect(s.today.workedSeconds).toBe(3600);
    expect(s.today.activity).toBeNull();
    expect(s.week.workedSeconds).toBe(7200);
  });
});
