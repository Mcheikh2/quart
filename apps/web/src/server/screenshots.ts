/**
 * Screenshot services behind `/api/v1/screenshots` (see the 3-step flow in `@quart/shared`'s
 * api.ts), deleting one with its 10-minute slot of time, and the person's own day/week totals.
 * Storage keys are always derived here from the viewer and the validated block start, never
 * taken from the client.
 */
import { and, asc, count, eq, gt, gte, inArray, isNull, lt, lte, or } from 'drizzle-orm';
import { DateTime } from 'luxon';
import {
  BLOCK_SECONDS,
  MAX_SCREENSHOT_BYTES,
  MAX_THUMB_BYTES,
  attributeWorkDay,
  idSchema,
  screenshotRegisterSchema,
  screenshotUploadSchema,
  type OwnSummary,
  type ScreenshotDeleteResponse,
  type ScreenshotDto,
  type ScreenshotRegisterRequest,
  type ScreenshotUploadRequest,
  type ScreenshotUploadResponse,
} from '@quart/shared';
import type { z } from 'zod';
import { audit } from '@/server/audit';
import type { Viewer } from '@/server/auth/viewer';
import { getBoard } from '@/server/board';
import type { Db } from '@/server/db/client';
import {
  activityBlocks,
  appUsage,
  companies,
  screenshots,
  timeEntries,
  type TimeEntry,
} from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { scheduleForMembership, timezoneForMembership } from '@/server/schedules';
import { assertValidKey, getObjectStore } from '@/server/storage/object-store';
import { entryDto, lockMember } from '@/server/time-entries';
import { bothAllow, companyStateNow } from '@/server/tracking';

type ScreenshotRow = typeof screenshots.$inferSelect;

const BLOCK_MS = BLOCK_SECONDS * 1000;
/** Device clocks may run a little ahead of ours. */
const CLOCK_SKEW_MS = 5 * 60_000;
const UPLOAD_LINK_SECONDS = 10 * 60;
const THUMB_LINK_SECONDS = 5 * 60;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const validation = () => new AppError('validation', 422);
const notFound = () => new AppError('not_found', 404);

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw validation();
  return result.data;
}

/**
 * `<company>/<member>/<block start as YYYYMMDDTHHmmZ, UTC>/<screenshot>[-thumb].webp`.
 * Both keys are checked against the storage key pattern.
 */
export function screenshotKeys(
  companyId: string,
  membershipId: string,
  blockStart: Date,
  screenshotId: string,
): { key: string; thumbKey: string } {
  const compact = `${blockStart.toISOString().slice(0, 16).replace(/[-:]/g, '')}Z`;
  const base = `${companyId}/${membershipId}/${compact}/${screenshotId}`;
  const keys = { key: `${base}.webp`, thumbKey: `${base}-thumb.webp` };
  assertValidKey(keys.key);
  assertValidKey(keys.thumbKey);
  return keys;
}

/**
 * The company's per-block count and whether it blurs screenshots, after the status rule every
 * tracking write shares (`frozenAllows`): while the company is read-only or suspended, only a
 * screenshot taken before the company froze, in a block that ended by then too, is still accepted.
 * Called under the member's lock.
 */
async function writableSettings(
  tx: Db,
  viewer: Viewer,
  shot: { blockStart: Date; takenAt: Date },
): Promise<{ limit: number; blur: boolean }> {
  const endsAt = Math.max(shot.takenAt.getTime(), shot.blockStart.getTime() + BLOCK_MS);
  if (!bothAllow(viewer, await companyStateNow(tx, viewer.companyId), new Date(endsAt))) {
    throw new AppError('company_read_only', 403);
  }
  const [company] = await tx
    .select({ per10: companies.screenshotsPer10Min, blur: companies.blurScreenshots })
    .from(companies)
    .where(eq(companies.id, viewer.companyId));
  if (!company) throw notFound();
  if (company.per10 <= 0) throw new AppError('screenshots_disabled', 403);
  return { limit: company.per10, blur: company.blur };
}

/**
 * Blurring is the company's rule, not the client's: while it is on, a new screenshot must say it
 * is blurred (a client with stale settings, or a queue filled offline, would otherwise upload a
 * sharp image).
 */
function assertBlurred(blur: boolean, blurred: boolean | undefined): void {
  if (blur && blurred !== true) throw validation();
}

/** The stored screenshot with this id, if any; somebody else's is `not_found`. */
async function existingById(tx: Db, viewer: Viewer, id: string): Promise<ScreenshotRow | null> {
  const [row] = await tx.select().from(screenshots).where(eq(screenshots.id, id));
  if (!row) return null;
  if (row.membershipId !== viewer.membershipId || row.companyId !== viewer.companyId) {
    throw notFound();
  }
  return row;
}

/** A live (not deleted) row that was registered with this block and instant. */
const samePayload = (row: ScreenshotRow, blockStart: Date, takenAt: Date) =>
  !row.deletedAt &&
  row.blockStart.getTime() === blockStart.getTime() &&
  row.takenAt.getTime() === takenAt.getTime();

/** The viewer's entry that contains `at` (a running one extends to now plus the clock skew), if any. */
async function entryAt(
  db: Db,
  viewer: Viewer,
  at: Date,
  now: Date,
): Promise<{ workDay: string } | null> {
  const [entry] = await db
    .select({ workDay: timeEntries.workDay, endedAt: timeEntries.endedAt })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.companyId, viewer.companyId),
        eq(timeEntries.membershipId, viewer.membershipId),
        lte(timeEntries.startedAt, at),
        or(isNull(timeEntries.endedAt), gt(timeEntries.endedAt, at)),
      ),
    )
    .limit(1);
  if (!entry || (entry.endedAt === null && at.getTime() > now.getTime() + CLOCK_SKEW_MS)) return null;
  return entry;
}

/** Block on the grid, `takenAt` in it, not ahead of us, and inside one of the viewer's entries. */
async function assertTiming(
  tx: Db,
  viewer: Viewer,
  blockStart: Date,
  takenAt: Date,
  now: Date,
): Promise<void> {
  const b = blockStart.getTime();
  const t = takenAt.getTime();
  if (b % BLOCK_MS !== 0 || t < b || t >= b + BLOCK_MS || t > now.getTime() + CLOCK_SKEW_MS) {
    throw validation();
  }
  if (!(await entryAt(tx, viewer, takenAt, now))) throw validation();
}

/** Non-deleted screenshots of the member in the block. */
async function countInBlock(tx: Db, viewer: Viewer, blockStart: Date): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(screenshots)
    .where(
      and(
        eq(screenshots.companyId, viewer.companyId),
        eq(screenshots.membershipId, viewer.membershipId),
        eq(screenshots.blockStart, blockStart),
        isNull(screenshots.deletedAt),
      ),
    );
  return row?.n ?? 0;
}

export async function currentWorkDay(db: Db, viewer: Viewer, now: Date): Promise<string> {
  return attributeWorkDay(
    now,
    await scheduleForMembership(db, viewer.companyId, viewer.membershipId),
    await timezoneForMembership(db, viewer.companyId, viewer.membershipId),
  );
}

/**
 * Step 1: signed links (10 minutes) for the full image and the thumbnail. Checks the setting,
 * the timing and the block's count under the member's lock; the keys come from the server.
 */
export async function requestScreenshotUpload(
  db: Db,
  viewer: Viewer,
  req: ScreenshotUploadRequest,
  now: Date,
): Promise<ScreenshotUploadResponse> {
  const data = parse(screenshotUploadSchema, req);
  const id = data.screenshotId.toLowerCase();
  const blockStart = new Date(data.blockStart);
  const takenAt = new Date(data.takenAt);
  const { key, thumbKey } = screenshotKeys(viewer.companyId, viewer.membershipId, blockStart, id);

  await db.transaction(async (tx) => {
    await lockMember(tx, viewer.membershipId);
    const { limit, blur } = await writableSettings(tx, viewer, { blockStart, takenAt });
    // Never hand out links for an id that exists: they would overwrite its image or orphan keys.
    const existing = await existingById(tx, viewer, id);
    if (existing) {
      if (!samePayload(existing, blockStart, takenAt)) throw validation();
      throw new AppError('screenshot_registered', 409);
    }
    assertBlurred(blur, data.blurred);
    await assertTiming(tx, viewer, blockStart, takenAt, now);
    if ((await countInBlock(tx, viewer, blockStart)) >= limit) {
      throw new AppError('screenshot_limit', 409);
    }
  });

  const store = getObjectStore();
  const [upload, thumbUpload] = await Promise.all([
    store.presignPut(key, {
      contentType: 'image/webp',
      maxBytes: MAX_SCREENSHOT_BYTES,
      expiresInSeconds: UPLOAD_LINK_SECONDS,
    }),
    store.presignPut(thumbKey, {
      contentType: 'image/webp',
      maxBytes: MAX_THUMB_BYTES,
      expiresInSeconds: UPLOAD_LINK_SECONDS,
    }),
  ]);
  return { upload, thumbUpload };
}

async function toDto(row: ScreenshotRow, deletable: boolean): Promise<ScreenshotDto> {
  return {
    id: row.id,
    blockStart: row.blockStart.toISOString(),
    takenAt: row.takenAt.toISOString(),
    blurred: row.blurred,
    thumbUrl: await getObjectStore().presignGet(row.thumbKey, THUMB_LINK_SECONDS),
    deletable,
  };
}

/**
 * Spec 4.1: a person may delete their screenshot once its block has ended, and only while it
 * belongs to their current work day (`workDayOf`). Listing, registering and deleting all
 * apply this rule.
 */
const blockEnded = (row: ScreenshotRow, now: Date) =>
  row.blockStart.getTime() + BLOCK_MS <= now.getTime();

/**
 * The work day a screenshot belongs to: that of the entry it was taken in, else (no entry holds
 * that instant any more) the one its instant falls on.
 */
async function workDayOf(db: Db, viewer: Viewer, takenAt: Date, now: Date): Promise<string> {
  const entry = await entryAt(db, viewer, takenAt, now);
  if (entry) return entry.workDay;
  return attributeWorkDay(
    takenAt,
    await scheduleForMembership(db, viewer.companyId, viewer.membershipId),
    await timezoneForMembership(db, viewer.companyId, viewer.membershipId),
  );
}

/**
 * Step 3: stores the row once both objects are in storage and within the limits. Safe to
 * repeat with the same payload; the same id with another payload is `validation`.
 */
export async function registerScreenshot(
  db: Db,
  viewer: Viewer,
  req: ScreenshotRegisterRequest,
  now: Date,
): Promise<ScreenshotDto> {
  const data = parse(screenshotRegisterSchema, req);
  const id = data.screenshotId.toLowerCase();
  const blockStart = new Date(data.blockStart);
  const takenAt = new Date(data.takenAt);
  const { key, thumbKey } = screenshotKeys(viewer.companyId, viewer.membershipId, blockStart, id);

  const row = await db.transaction(async (tx) => {
    await lockMember(tx, viewer.membershipId);
    const { limit, blur } = await writableSettings(tx, viewer, { blockStart, takenAt });
    const existing = await existingById(tx, viewer, id);
    if (existing) {
      if (
        existing.deletedAt ||
        existing.blockStart.getTime() !== blockStart.getTime() ||
        existing.takenAt.getTime() !== takenAt.getTime() ||
        existing.blurred !== data.blurred
      ) {
        throw validation();
      }
      return existing;
    }
    assertBlurred(blur, data.blurred);
    await assertTiming(tx, viewer, blockStart, takenAt, now);
    if ((await countInBlock(tx, viewer, blockStart)) >= limit) {
      throw new AppError('screenshot_limit', 409);
    }
    const store = getObjectStore();
    const [full, thumb] = await Promise.all([store.head(key), store.head(thumbKey)]);
    if (
      !full ||
      !thumb ||
      full.bytes <= 0 ||
      full.bytes > MAX_SCREENSHOT_BYTES ||
      thumb.bytes <= 0 ||
      thumb.bytes > MAX_THUMB_BYTES
    ) {
      throw validation();
    }
    const [inserted] = await tx
      .insert(screenshots)
      .values({
        id,
        companyId: viewer.companyId,
        membershipId: viewer.membershipId,
        blockStart,
        takenAt,
        storageKey: key,
        thumbKey,
        blurred: data.blurred,
      })
      .returning();
    return inserted!;
  });

  const deletable =
    blockEnded(row, now) &&
    (await workDayOf(db, viewer, row.takenAt, now)) === (await currentWorkDay(db, viewer, now));
  return toDto(row, deletable);
}

/**
 * The viewer's own non-deleted screenshots taken in their entries of work day `day`
 * (`YYYY-MM-DD`), oldest first, each with a 5-minute thumbnail link.
 */
export async function listOwnScreenshots(
  db: Db,
  viewer: Viewer,
  day: string,
  now: Date,
): Promise<ScreenshotDto[]> {
  if (!DAY_PATTERN.test(day) || !DateTime.fromISO(day).isValid) throw validation();
  const rows = await db
    .select({ shot: screenshots })
    .from(screenshots)
    .innerJoin(
      timeEntries,
      and(
        eq(timeEntries.membershipId, screenshots.membershipId),
        eq(timeEntries.companyId, screenshots.companyId),
        eq(timeEntries.workDay, day),
        gte(screenshots.takenAt, timeEntries.startedAt),
        or(isNull(timeEntries.endedAt), lt(screenshots.takenAt, timeEntries.endedAt)),
      ),
    )
    .where(
      and(
        eq(screenshots.companyId, viewer.companyId),
        eq(screenshots.membershipId, viewer.membershipId),
        isNull(screenshots.deletedAt),
      ),
    )
    .orderBy(asc(screenshots.takenAt));
  const isToday = day === (await currentWorkDay(db, viewer, now));
  return Promise.all(rows.map(({ shot }) => toDto(shot, isToday && blockEnded(shot, now))));
}

const ownEntries = (viewer: Viewer) =>
  and(
    eq(timeEntries.companyId, viewer.companyId),
    eq(timeEntries.membershipId, viewer.membershipId),
  );

/**
 * Cuts the slot [blockStart, blockStart + 10 min) out of the viewer's entries of work day `day`
 * that meet it (two when a project switch falls inside it). An entry inside the slot is deleted,
 * with its blocks; one that starts or ends inside it is trimmed; one that spans it is cut in
 * two: it ends at the slot's start, and a new entry (server id; same project, task, source,
 * work day and end, so running when it was) starts at the slot's end and takes over its blocks
 * from there on. The head is closed before the tail is inserted, so the member never has two
 * running entries. Returns the time removed, the remaining entries (oldest first) and the ids of
 * the deleted ones.
 */
async function cutSlot(
  tx: Db,
  viewer: Viewer,
  blockStart: Date,
  day: string,
): Promise<{ removedMs: number; entries: TimeEntry[]; deletedIds: string[] }> {
  const slotEnd = new Date(blockStart.getTime() + BLOCK_MS);
  const met = await tx
    .select()
    .from(timeEntries)
    .where(
      and(
        ownEntries(viewer),
        eq(timeEntries.workDay, day),
        lt(timeEntries.startedAt, slotEnd),
        or(isNull(timeEntries.endedAt), gt(timeEntries.endedAt, blockStart)),
      ),
    )
    .orderBy(asc(timeEntries.startedAt));

  let removedMs = 0;
  const entries: TimeEntry[] = [];
  const deletedIds: string[] = [];
  for (const entry of met) {
    const start = entry.startedAt.getTime();
    // The slot has ended, so a running entry goes on past it.
    const end = entry.endedAt ? entry.endedAt.getTime() : Infinity;
    removedMs += Math.min(end, slotEnd.getTime()) - Math.max(start, blockStart.getTime());
    const keepsHead = start < blockStart.getTime();
    const keepsTail = end > slotEnd.getTime();
    const byId = and(eq(timeEntries.id, entry.id), ownEntries(viewer));

    if (!keepsHead && !keepsTail) {
      await tx.delete(timeEntries).where(byId);
      deletedIds.push(entry.id);
      continue;
    }
    if (!keepsHead || !keepsTail) {
      const [row] = await tx
        .update(timeEntries)
        .set(keepsTail ? { startedAt: slotEnd } : { endedAt: blockStart })
        .where(byId)
        .returning();
      entries.push(row!);
      continue;
    }
    const [head] = await tx
      .update(timeEntries)
      .set({ endedAt: blockStart })
      .where(byId)
      .returning();
    const [tail] = await tx
      .insert(timeEntries)
      .values({
        companyId: entry.companyId,
        membershipId: entry.membershipId,
        projectId: entry.projectId,
        taskId: entry.taskId,
        startedAt: slotEnd,
        endedAt: entry.endedAt,
        source: entry.source,
        workDay: entry.workDay,
      })
      .returning();
    await tx
      .update(activityBlocks)
      .set({ timeEntryId: tail!.id })
      .where(
        and(
          eq(activityBlocks.companyId, viewer.companyId),
          eq(activityBlocks.membershipId, viewer.membershipId),
          eq(activityBlocks.timeEntryId, entry.id),
          gte(activityBlocks.blockStart, slotEnd),
        ),
      );
    entries.push(head!, tail!);
  }
  return { removedMs, entries, deletedIds };
}

/** Best effort, after the commit: a failure is logged and the rows stay marked deleted. */
async function deleteObjects(keys: string[]): Promise<void> {
  await Promise.all(
    keys.map(async (key) => {
      try {
        await getObjectStore().delete(key);
      } catch (err) {
        console.error('[screenshots] could not delete object', key, err);
      }
    }),
  );
}

/**
 * Deletes the viewer's own screenshot and removes its 10-minute slot from their time (spec 4.1;
 * see `ScreenshotDeleteResponse`). One transaction under the member's lock: the slot is cut
 * out of their entries of the screenshot's work day, the slot's block and apps are deleted,
 * the block's screenshots of that work day are marked deleted, and an audit row records it.
 * The image objects are deleted after the commit. Allowed while the company is read-only: it
 * only removes data, as the person's own privacy control.
 */
export async function deleteOwnScreenshot(
  db: Db,
  viewer: Viewer,
  id: string,
  now: Date,
): Promise<ScreenshotDeleteResponse> {
  const shotId = parse(idSchema, id).toLowerCase();
  const { response, keys } = await db.transaction(async (tx) => {
    await lockMember(tx, viewer.membershipId);
    const shot = await existingById(tx, viewer, shotId);
    if (!shot || shot.deletedAt) throw notFound();
    if (!blockEnded(shot, now)) throw new AppError('screenshot_block_open', 409);
    const day = await workDayOf(tx, viewer, shot.takenAt, now);
    if (day !== (await currentWorkDay(tx, viewer, now))) {
      throw new AppError('screenshot_locked', 409);
    }

    const { blockStart } = shot;
    // The block's other screenshots of this work day go too. One taken on another (locked) day,
    // when a work-day boundary falls inside the slot, stays. Decided before the cut moves entries.
    const live = await tx
      .select({
        id: screenshots.id,
        takenAt: screenshots.takenAt,
        key: screenshots.storageKey,
        thumbKey: screenshots.thumbKey,
      })
      .from(screenshots)
      .where(
        and(
          eq(screenshots.companyId, viewer.companyId),
          eq(screenshots.membershipId, viewer.membershipId),
          eq(screenshots.blockStart, blockStart),
          isNull(screenshots.deletedAt),
        ),
      );
    const gone: typeof live = [];
    for (const s of live) {
      if (s.id === shot.id || (await workDayOf(tx, viewer, s.takenAt, now)) === day) gone.push(s);
    }

    await tx
      .delete(activityBlocks)
      .where(
        and(
          eq(activityBlocks.companyId, viewer.companyId),
          eq(activityBlocks.membershipId, viewer.membershipId),
          eq(activityBlocks.blockStart, blockStart),
        ),
      );
    await tx
      .delete(appUsage)
      .where(
        and(
          eq(appUsage.companyId, viewer.companyId),
          eq(appUsage.membershipId, viewer.membershipId),
          eq(appUsage.blockStart, blockStart),
        ),
      );
    const { removedMs, entries, deletedIds } = await cutSlot(tx, viewer, blockStart, day);
    await tx
      .update(screenshots)
      .set({ deletedAt: now })
      .where(
        and(
          eq(screenshots.companyId, viewer.companyId),
          eq(screenshots.membershipId, viewer.membershipId),
          inArray(screenshots.id, gone.map((s) => s.id)),
        ),
      );
    const removedSeconds = Math.round(removedMs / 1000);
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'screenshot.deleted',
      targetType: 'screenshot',
      targetId: shot.id,
      meta: { blockStart: blockStart.toISOString(), removedSeconds },
    });
    const [running] = await tx
      .select({ id: timeEntries.id })
      .from(timeEntries)
      .where(and(ownEntries(viewer), isNull(timeEntries.endedAt)))
      .limit(1);
    return {
      response: {
        removedSeconds,
        entries: entries.map(entryDto),
        deletedEntryIds: deletedIds,
        runningEntryId: running?.id ?? null,
      },
      keys: gone.flatMap((g) => [g.key, g.thumbKey]),
    };
  });

  await deleteObjects(keys);
  return response;
}

/**
 * The person's own totals: the current work day from their board row, and the ISO week
 * (Monday first, in their time zone) of that day, summing entries by `work_day`; running
 * entries count up to `now`.
 */
export async function getOwnSummary(db: Db, viewer: Viewer, now: Date): Promise<OwnSummary> {
  const zone = await timezoneForMembership(db, viewer.companyId, viewer.membershipId);
  const workDay = await currentWorkDay(db, viewer, now);
  const board = await getBoard(db, viewer, { day: workDay, now });
  const row = board.rows.find((r) => r.membershipId === viewer.membershipId);

  const monday = DateTime.fromISO(workDay, { zone }).startOf('week');
  const entries = await db
    .select({ startedAt: timeEntries.startedAt, endedAt: timeEntries.endedAt })
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.companyId, viewer.companyId),
        eq(timeEntries.membershipId, viewer.membershipId),
        gte(timeEntries.workDay, monday.toISODate()!),
        lte(timeEntries.workDay, monday.plus({ days: 6 }).toISODate()!),
      ),
    );
  const ms = entries.reduce(
    (sum, e) => sum + Math.max(0, (e.endedAt ?? now).getTime() - e.startedAt.getTime()),
    0,
  );
  return {
    today: {
      workDay,
      workedSeconds: row?.workedSeconds ?? 0,
      activity: row?.activity ?? null,
    },
    week: { workedSeconds: Math.floor(ms / 1000) },
  };
}
