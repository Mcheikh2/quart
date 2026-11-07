/**
 * Tracking services behind the public `/api/v1` used by the desktop app and the extension:
 * device login, the single timer, 10-minute activity blocks and heartbeats.
 * Every function takes the time as `now`; route handlers pass `new Date()`.
 */
import { and, eq, gt, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import {
  BLOCK_SECONDS,
  attributeWorkDay,
  blockBatchSchema,
  deviceLoginSchema,
  entryUpsertSchema,
  heartbeatSchema,
  idSchema,
  type AppUsageUpload,
  type BlockUpload,
  type DeviceLoginRequest,
  type DeviceLoginResponse,
  type EntryDto,
  type EntryUpsert,
  type MeResponse,
  type TrackingSettings,
} from '@quart/shared';
import type { z } from 'zod';
import { createSession, loginWithPassword, revokeSession } from '@/server/auth/sessions';
import { viewerFromToken, type Viewer } from '@/server/auth/viewer';
import type { Db } from '@/server/db/client';
import {
  activityBlocks,
  appUsage,
  companies,
  memberships,
  presence,
  projects,
  tasks,
  timeEntries,
  users,
  type TimeEntry,
} from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { listProjectsForTracking } from '@/server/projects';
import { scheduleForMembership, timezoneForMembership } from '@/server/schedules';

/** Device clocks may run a little ahead of ours. */
const CLOCK_SKEW_MS = 5 * 60_000;
const MAX_ENTRY_MS = 24 * 3_600_000;
const BLOCK_MS = BLOCK_SECONDS * 1000;

const validation = () => new AppError('validation', 422);
const notFound = () => new AppError('not_found', 404);

/** Services validate their own input too, so direct callers get the same guarantees as the API. */
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw validation();
  return result.data;
}

/** Read-only and suspended companies can view and export, but not track (spec 8.1). */
function assertCanTrack(viewer: Viewer): void {
  if (viewer.companyStatus === 'read_only' || viewer.companyStatus === 'suspended') {
    throw new AppError('company_read_only', 403);
  }
}

/** Serialises one member's tracking writes: timer switches, overlap checks and block uploads. */
async function lockMember(tx: Db, viewer: Viewer): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'tracking:' + viewer.membershipId}))`);
}

const ownEntries = (viewer: Viewer) =>
  and(eq(timeEntries.membershipId, viewer.membershipId), eq(timeEntries.companyId, viewer.companyId));

function toDto(row: TimeEntry): EntryDto {
  return {
    id: row.id,
    projectId: row.projectId,
    taskId: row.taskId,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    source: row.source,
    workDay: row.workDay,
  };
}

/* ---------- device login and me ---------- */

/** The same 401 for an unknown email, a wrong password or a deactivated member. */
export async function deviceLogin(
  db: Db,
  input: DeviceLoginRequest,
  now: Date,
): Promise<DeviceLoginResponse> {
  const data = parse(deviceLoginSchema, input);
  const account = await loginWithPassword(db, data.email, data.password);
  if (!account) throw new AppError('unauthorized', 401);
  const { token } = await createSession(db, account.userId, {
    kind: 'device',
    deviceName: data.deviceName,
    platform: data.platform,
    now,
  });
  const viewer = await viewerFromToken(db, token, now, { kind: 'device' });
  if (!viewer) {
    await revokeSession(db, token);
    throw new AppError('unauthorized', 401);
  }
  return { token, me: await getMe(db, viewer) };
}

export async function getMe(db: Db, viewer: Viewer): Promise<MeResponse> {
  const [row] = await db
    .select({
      userId: users.id,
      userName: users.name,
      email: users.email,
      locale: users.locale,
      membershipId: memberships.id,
      role: memberships.role,
      companyId: companies.id,
      companyName: companies.name,
      timezone: companies.timezone,
      status: companies.status,
      screenshotsPer10Min: companies.screenshotsPer10Min,
      blurScreenshots: companies.blurScreenshots,
      idleMinutes: companies.idleMinutes,
      trackWindowTitles: companies.trackWindowTitles,
      trackFullUrls: companies.trackFullUrls,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(companies, eq(companies.id, memberships.companyId))
    .where(
      and(eq(memberships.id, viewer.membershipId), eq(memberships.companyId, viewer.companyId)),
    )
    .limit(1);
  if (!row) throw notFound();
  return {
    user: { id: row.userId, name: row.userName, email: row.email, locale: row.locale },
    membership: { id: row.membershipId, role: row.role },
    company: {
      id: row.companyId,
      name: row.companyName,
      timezone: row.timezone,
      status: row.status,
      tracking: {
        // the table's CHECK keeps this within 0-3
        screenshotsPer10Min: row.screenshotsPer10Min as TrackingSettings['screenshotsPer10Min'],
        blurScreenshots: row.blurScreenshots,
        idleMinutes: row.idleMinutes,
        trackWindowTitles: row.trackWindowTitles,
        trackFullUrls: row.trackFullUrls,
      },
    },
    projects: await listProjectsForTracking(db, viewer),
  };
}

/* ---------- the timer ---------- */

/** Active project of the viewer's company, and if given an active task of that same project. */
async function assertTrackable(
  tx: Db,
  viewer: Viewer,
  projectId: string,
  taskId: string | null,
): Promise<void> {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.companyId, viewer.companyId),
        isNull(projects.archivedAt),
      ),
    );
  if (!project) throw notFound();
  if (taskId === null) return;
  const [task] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.id, taskId),
        eq(tasks.companyId, viewer.companyId),
        eq(tasks.projectId, projectId),
        isNull(tasks.archivedAt),
      ),
    );
  if (!task) throw notFound();
}

/**
 * Creates or updates the viewer's entry `id` (generated by the client, so retries are safe).
 * `endedAt: null` starts a timer and stops the member's other running timer at this start;
 * a running timer that started at or after this one is a conflict (`overlap`) instead, since
 * closing it would erase it. Closed entries of the member may not overlap (`overlap`).
 */
export async function upsertEntry(
  db: Db,
  viewer: Viewer,
  id: string,
  input: EntryUpsert,
  now: Date,
): Promise<EntryDto> {
  assertCanTrack(viewer);
  const entryId = parse(idSchema, id).toLowerCase();
  const data = parse(entryUpsertSchema, input);
  // Manual time is requested and approved on the web (spec 4.3); a device never posts it.
  if (data.source === 'manual') throw validation();
  const projectId = data.projectId.toLowerCase();
  const taskId = data.taskId === null ? null : data.taskId.toLowerCase();
  const startedAt = new Date(data.startedAt);
  const endedAt = data.endedAt === null ? null : new Date(data.endedAt);
  const latest = now.getTime() + CLOCK_SKEW_MS;
  if (startedAt.getTime() > latest) throw validation();
  if (endedAt) {
    const ms = endedAt.getTime() - startedAt.getTime();
    if (ms <= 0 || ms > MAX_ENTRY_MS || endedAt.getTime() > latest) throw validation();
  }

  return db.transaction(async (tx) => {
    await lockMember(tx, viewer);
    const [existing] = await tx
      .select()
      .from(timeEntries)
      .where(and(eq(timeEntries.id, entryId), ownEntries(viewer)));

    // Only a new or changed project/task must be open, so archiving a project
    // never strands a running timer that is already on it.
    if (!existing || existing.projectId !== projectId || existing.taskId !== taskId) {
      await assertTrackable(tx, viewer, projectId, taskId);
    }

    const others = and(ownEntries(viewer), ne(timeEntries.id, entryId));
    const [clash] = await tx
      .select({ id: timeEntries.id })
      .from(timeEntries)
      .where(
        and(
          others,
          isNotNull(timeEntries.endedAt),
          gt(timeEntries.endedAt, startedAt),
          endedAt ? lt(timeEntries.startedAt, endedAt) : undefined,
        ),
      )
      .limit(1);
    if (clash) throw new AppError('overlap', 409);

    if (!endedAt) {
      const [running] = await tx
        .select({ id: timeEntries.id, startedAt: timeEntries.startedAt })
        .from(timeEntries)
        .where(and(others, isNull(timeEntries.endedAt)));
      if (running) {
        if (running.startedAt.getTime() >= startedAt.getTime()) throw new AppError('overlap', 409);
        await tx
          .update(timeEntries)
          .set({ endedAt: startedAt })
          .where(and(eq(timeEntries.id, running.id), ownEntries(viewer)));
      }
    }

    // Keep the work day of an entry whose start didn't move, so retries and stops never shift it.
    const workDay =
      existing && existing.startedAt.getTime() === startedAt.getTime()
        ? existing.workDay
        : attributeWorkDay(
            startedAt,
            await scheduleForMembership(tx, viewer.companyId, viewer.membershipId),
            await timezoneForMembership(tx, viewer.membershipId),
          );

    const values = { projectId, taskId, startedAt, endedAt, source: data.source, workDay };
    if (existing) {
      const [row] = await tx
        .update(timeEntries)
        .set(values)
        .where(and(eq(timeEntries.id, existing.id), ownEntries(viewer)))
        .returning();
      if (workDay !== existing.workDay) {
        await tx
          .update(activityBlocks)
          .set({ workDay })
          .where(
            and(
              eq(activityBlocks.timeEntryId, existing.id),
              eq(activityBlocks.companyId, viewer.companyId),
            ),
          );
      }
      return toDto(row!);
    }
    const [row] = await tx
      .insert(timeEntries)
      .values({
        id: entryId,
        companyId: viewer.companyId,
        membershipId: viewer.membershipId,
        ...values,
      })
      .onConflictDoNothing({ target: timeEntries.id })
      .returning();
    // The id is already taken by somebody else's entry; rolls back anything done above.
    if (!row) throw notFound();
    return toDto(row);
  });
}

export async function getRunningEntry(db: Db, viewer: Viewer): Promise<EntryDto | null> {
  const [row] = await db
    .select()
    .from(timeEntries)
    .where(and(ownEntries(viewer), isNull(timeEntries.endedAt)))
    .limit(1);
  return row ? toDto(row) : null;
}

/* ---------- activity blocks ---------- */

const HAS_SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;

/**
 * The lowercase host name of a URL or bare host (`https://mail.google.com/mail/u/0` and
 * `Mail.Google.com/inbox` both give `mail.google.com`), or null when there is no host to keep.
 * Never returns a path, query, fragment, port or credentials.
 */
export function reduceToHost(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  try {
    return new URL(HAS_SCHEME.test(s) ? s : `http://${s}`).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Applies the company's privacy settings on the server, whatever the client sent (spec 6). */
function privateApps(
  apps: AppUsageUpload[],
  settings: { trackWindowTitles: boolean; trackFullUrls: boolean },
): Array<{ kind: AppUsageUpload['kind']; name: string; title: string | null; seconds: number }> {
  const out = [];
  for (const app of apps) {
    let name = app.name;
    if (app.kind === 'domain' && !settings.trackFullUrls) {
      const host = reduceToHost(name);
      if (!host) continue; // nothing we could keep without its path
      name = host;
    }
    const title = settings.trackWindowTitles && app.title ? app.title : null;
    out.push({ kind: app.kind, name, title, seconds: app.seconds });
  }
  return out;
}

/**
 * Stores up to 50 blocks, all or none. A block replaces any earlier upload of the same
 * 10-minute slot, including its apps, so re-sending after a lost response is safe.
 */
export async function recordBlocks(
  db: Db,
  viewer: Viewer,
  blocks: BlockUpload[],
  now: Date,
): Promise<{ accepted: number }> {
  assertCanTrack(viewer);
  const batch = parse(blockBatchSchema, blocks);
  if (batch.length === 0) return { accepted: 0 };
  if (batch.some((b) => Date.parse(b.blockStart) > now.getTime())) throw validation();
  const entryIds = [...new Set(batch.map((b) => b.entryId.toLowerCase()))];

  return db.transaction(async (tx) => {
    await lockMember(tx, viewer);
    const [settings] = await tx
      .select({
        trackWindowTitles: companies.trackWindowTitles,
        trackFullUrls: companies.trackFullUrls,
      })
      .from(companies)
      .where(eq(companies.id, viewer.companyId));
    if (!settings) throw notFound();

    const entries = await tx
      .select({
        id: timeEntries.id,
        startedAt: timeEntries.startedAt,
        endedAt: timeEntries.endedAt,
        workDay: timeEntries.workDay,
      })
      .from(timeEntries)
      .where(and(inArray(timeEntries.id, entryIds), ownEntries(viewer)));
    const byId = new Map(entries.map((e) => [e.id, e]));

    const planned = batch.map((b) => {
      const entry = byId.get(b.entryId.toLowerCase());
      if (!entry) throw notFound();
      const start = Date.parse(b.blockStart);
      const entryEnd = (entry.endedAt ?? now).getTime();
      if (!(start < entryEnd && start + BLOCK_MS > entry.startedAt.getTime())) throw validation();
      return { block: b, entry, blockStart: new Date(start) };
    });

    for (const { block, entry, blockStart } of planned) {
      const counts = {
        timeEntryId: entry.id,
        workDay: entry.workDay,
        trackedSeconds: block.trackedSeconds,
        activeSeconds: block.activeSeconds,
        keyboardSeconds: block.keyboardSeconds,
        mouseSeconds: block.mouseSeconds,
        idleSeconds: block.idleSeconds,
      };
      await tx
        .insert(activityBlocks)
        .values({
          companyId: viewer.companyId,
          membershipId: viewer.membershipId,
          blockStart,
          ...counts,
        })
        .onConflictDoUpdate({
          target: [activityBlocks.membershipId, activityBlocks.blockStart],
          set: counts,
        });
      await tx
        .delete(appUsage)
        .where(
          and(
            eq(appUsage.membershipId, viewer.membershipId),
            eq(appUsage.companyId, viewer.companyId),
            eq(appUsage.blockStart, blockStart),
          ),
        );
      const apps = privateApps(block.apps, settings);
      if (apps.length > 0) {
        await tx.insert(appUsage).values(
          apps.map((app) => ({
            companyId: viewer.companyId,
            membershipId: viewer.membershipId,
            blockStart,
            ...app,
          })),
        );
      }
    }
    return { accepted: planned.length };
  });
}

/* ---------- presence ---------- */

/**
 * Records that the member's app is alive. Allowed for read-only companies: presence is not
 * tracking data, and it keeps a signed-in app reporting while the company can't track.
 */
export async function heartbeat(
  db: Db,
  viewer: Viewer,
  platform: string,
  now: Date,
): Promise<void> {
  const data = parse(heartbeatSchema, { platform });
  await db
    .insert(presence)
    .values({
      membershipId: viewer.membershipId,
      companyId: viewer.companyId,
      lastHeartbeatAt: now,
      platform: data.platform,
    })
    .onConflictDoUpdate({
      target: presence.membershipId,
      set: { lastHeartbeatAt: now, platform: data.platform },
    });
}
