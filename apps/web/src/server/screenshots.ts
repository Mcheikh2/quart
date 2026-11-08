/**
 * Screenshot services behind `/api/v1/screenshots` (see the 3-step flow in `@quart/shared`'s
 * api.ts) and the person's own day/week totals. Storage keys are always derived here from the
 * viewer and the validated block start, never taken from the client.
 */
import { and, asc, count, eq, gt, gte, isNull, lt, lte, or } from 'drizzle-orm';
import { DateTime } from 'luxon';
import {
  BLOCK_SECONDS,
  MAX_SCREENSHOT_BYTES,
  MAX_THUMB_BYTES,
  attributeWorkDay,
  screenshotRegisterSchema,
  screenshotUploadSchema,
  type OwnSummary,
  type ScreenshotDto,
  type ScreenshotRegisterRequest,
  type ScreenshotUploadRequest,
  type ScreenshotUploadResponse,
} from '@quart/shared';
import type { z } from 'zod';
import type { Viewer } from '@/server/auth/viewer';
import { getBoard } from '@/server/board';
import type { Db } from '@/server/db/client';
import { companies, screenshots, timeEntries } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { scheduleForMembership, timezoneForMembership } from '@/server/schedules';
import { assertValidKey, getObjectStore } from '@/server/storage/object-store';
import { lockMember } from '@/server/time-entries';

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

/** The company's per-block count, after the status checks every write shares. */
async function writableSettings(tx: Db, viewer: Viewer): Promise<number> {
  if (viewer.companyStatus === 'read_only' || viewer.companyStatus === 'suspended') {
    throw new AppError('company_read_only', 403);
  }
  const [company] = await tx
    .select({ per10: companies.screenshotsPer10Min })
    .from(companies)
    .where(eq(companies.id, viewer.companyId));
  if (!company) throw notFound();
  if (company.per10 <= 0) throw new AppError('screenshots_disabled', 403);
  return company.per10;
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
    const limit = await writableSettings(tx, viewer);
    // Never hand out links for an id that exists: they would overwrite its image or orphan keys.
    const existing = await existingById(tx, viewer, id);
    if (existing) {
      if (!samePayload(existing, blockStart, takenAt)) throw validation();
      throw new AppError('screenshot_registered', 409);
    }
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

const blockEnded = (row: ScreenshotRow, now: Date) =>
  row.blockStart.getTime() + BLOCK_MS <= now.getTime();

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
    const limit = await writableSettings(tx, viewer);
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

  // The member's current work day, and the screenshot's block is over.
  let deletable = false;
  if (blockEnded(row, now)) {
    const entry = await entryAt(db, viewer, row.takenAt, now);
    deletable = !!entry && entry.workDay === (await currentWorkDay(db, viewer, now));
  }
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
