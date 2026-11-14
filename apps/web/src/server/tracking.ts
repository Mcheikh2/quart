/**
 * Tracking services behind the public `/api/v1` used by the desktop app and the extension:
 * device keys, the single timer, 10-minute activity blocks and heartbeats.
 * Every function takes the time as `now`; route handlers pass `new Date()`.
 */
import { and, eq, gt, inArray, isNull, lt, ne, or } from 'drizzle-orm';
import {
  BLOCK_SECONDS,
  attributeWorkDay,
  blockBatchSchema,
  deviceExchangeSchema,
  deviceInfoSchema,
  entryUpsertSchema,
  heartbeatSchema,
  idSchema,
  type AppUsageUpload,
  type BlockRejection,
  type BlockUpload,
  type BlocksUploadResponse,
  type DeviceExchangeRequest,
  type DeviceInfo,
  type DeviceLoginResponse,
  type EntryDto,
  type EntryUpsert,
  type MeResponse,
  type TrackingSettings,
} from '@quart/shared';
import type { z } from 'zod';
import { getClerk } from '@/server/auth/clerk';
import { createSession, revokeSession } from '@/server/auth/sessions';
import { resolveClerkUser, viewerFromToken, type ResolvedClerkUser, type Viewer } from '@/server/auth/viewer';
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
import { desktopOrigin } from '@/server/env';
import { AppError } from '@/server/errors';
import { listProjectsForTracking } from '@/server/projects';
import { scheduleForMembership, timezoneForMembership } from '@/server/schedules';
import { MAX_ENTRY_MS, closingAt, entryDto, lockMember } from '@/server/time-entries';

/** Device clocks may run a little ahead of ours. */
const CLOCK_SKEW_MS = 5 * 60_000;
/** How far back a device may create an entry (an offline queue catching up). */
const MAX_BACKDATE_MS = 7 * 24 * 3_600_000;
const BLOCK_MS = BLOCK_SECONDS * 1000;

const validation = () => new AppError('validation', 422);
const notFound = () => new AppError('not_found', 404);
const overlap = () => new AppError('overlap', 409);

/** Services validate their own input too, so direct callers get the same guarantees as the API. */
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw validation();
  return result.data;
}

const readOnly = () => new AppError('company_read_only', 403);

const ownEntries = (viewer: Viewer) =>
  and(eq(timeEntries.membershipId, viewer.membershipId), eq(timeEntries.companyId, viewer.companyId));

/* ---------- the company's status ---------- */

/** What the frozen rule reads: the company's status, and since when it is frozen. */
export type CompanyState = Pick<Viewer, 'companyStatus' | 'companyFrozenSince'>;

/** Read-only and suspended companies can view and export, but not track (spec 8.1). */
const isFrozen = (state: CompanyState) =>
  state.companyStatus === 'read_only' || state.companyStatus === 'suspended';

/**
 * The frozen rule (spec §5.3a), the one place it is written. A read-only or suspended company
 * can't track, but work that ended by the moment it stopped being active still counts, so an
 * offline laptop's queue isn't lost: a write is allowed when all of its time ends at or before
 * `companyFrozenSince`. That is the first freeze: a later switch between read-only and suspended
 * doesn't move it, since work after it was done while tracking was already frozen. `endsAt` is
 * an entry's end, or the end of a block's or a screenshot's 10-minute slot; null is a running
 * entry, which never ends by then. A freeze from before Plan 3 recorded the instant (null) lets
 * nothing through. An active company writes anything.
 *
 * Stops are the one other write a frozen company may make (`upsertEntry`), as before Plan 3.
 */
export function frozenAllows(state: CompanyState, endsAt: Date | null): boolean {
  if (!isFrozen(state)) return true;
  const since = state.companyFrozenSince;
  return endsAt !== null && since !== null && endsAt.getTime() <= since.getTime();
}

/**
 * The company's state as it is now. Read it under the member's lock (`lockMember`, taken first):
 * the request's viewer was read before, so a status change that committed in between applies
 * too. `setCompanyStatus` takes every member's lock before it closes running entries, so a write
 * either commits before the change (and the change closes what it started) or sees it here.
 */
export async function companyStateNow(tx: Db, companyId: string): Promise<CompanyState> {
  const [row] = await tx
    .select({ status: companies.status, frozenSince: companies.frozenSince })
    .from(companies)
    .where(eq(companies.id, companyId));
  if (!row) throw notFound();
  return { companyStatus: row.status, companyFrozenSince: row.frozenSince };
}

/** The frozen rule under both reads of the company: the request's viewer, and `companyStateNow`. */
export function bothAllow(viewer: CompanyState, current: CompanyState, endsAt: Date | null): boolean {
  return frozenAllows(viewer, endsAt) && frozenAllows(current, endsAt);
}

/* ---------- device keys and me ---------- */

/**
 * A device key for a person whose identity is already proven (Plan 3C: by a Clerk session token in
 * `device-exchange`, or the dev-only key route), with `me`. Unknown, deactivated and seller
 * accounts get the same 401. A suspended company's member gets 403 `company_suspended` and no key,
 * so the app can say why (spec §5.3a). A read-only company signs in: only its writes are refused.
 */
export async function issueDeviceKey(
  db: Db,
  userId: string,
  device: DeviceInfo,
  now: Date,
): Promise<DeviceLoginResponse> {
  // checked here, whoever calls (the exchange route, the dev key route): 422 `validation`
  const info = parse(deviceInfoSchema, device);
  const [known] = await db.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  if (!known) throw new AppError('unauthorized', 401);
  const { token } = await createSession(db, userId, {
    kind: 'device',
    deviceName: info.deviceName,
    platform: info.platform,
    now,
  });
  const viewer = await viewerFromToken(db, token, now);
  if (!viewer) {
    await revokeSession(db, token);
    throw new AppError('unauthorized', 401);
  }
  if (viewer.companyStatus === 'suspended') {
    await revokeSession(db, token);
    throw new AppError('company_suspended', 403);
  }
  return { token, me: await getMe(db, viewer) };
}

/** What a failed Clerk call says, for the log: its kind, status and code, never what was sent. */
function clerkFailure(err: unknown): string {
  const e = err as { status?: unknown; errors?: Array<{ code?: unknown }>; name?: unknown } | null;
  const parts = [typeof e?.name === 'string' ? e.name : 'Error'];
  if (typeof e?.status === 'number') parts.push(`status ${e.status}`);
  const code = e?.errors?.[0]?.code;
  if (typeof code === 'string') parts.push(code);
  return parts.join(', ');
}

/** An error from Clerk's SDK (`ClerkAPIResponseError` and its kin carry `clerkError: true`). */
const isClerkError = (err: unknown) => (err as { clerkError?: unknown } | null)?.clerkError === true;

/** Clerk not answering, said once in the log (never the token) and to the desktop as 503. */
function clerkUnavailable(what: string, err: unknown): AppError {
  console.error(`[api] device-exchange: Clerk could not ${what} (${clerkFailure(err)})`);
  return new AppError('clerk_unavailable', 503);
}

/**
 * The desktop's sign-in (spec §4.2): trades the Clerk session token its sign-in window got for a
 * Quart device key and `me`, the same answer the password sign-in gave. In order:
 *
 * 1. the body (422 `validation`), before Clerk is asked;
 * 2. the token, through the seam: genuine, unexpired, made for the desktop's origin
 *    (`authorizedParties` = `QUART_DESKTOP_ORIGIN`), and its Clerk session still active, so a
 *    token replayed after sign-out is refused. Anything else is 401 `unauthorized`; Clerk not
 *    answering is 503 `clerk_unavailable`;
 * 3. the account, as the web routes it after sign-in (`resolveClerkUser`, which links an unlinked
 *    member by their verified address once): no Quart user (an unfinished sign-up or a pending
 *    invite) is 401 `account_incomplete`, a deactivated member 401 `account_deactivated`, a seller
 *    401 `seller_account`, a suspended company 403 `company_suspended`. For an unlinked account
 *    that asks Clerk for the user: Clerk refusing (a 429, say) or not answering (the SDK wraps a
 *    network failure in the same `ClerkAPIResponseError`) is 503 too, while a failure of Quart's
 *    (the database) stays a logged 500;
 * 4. `issueDeviceKey`, which checks the membership and the company again as it makes the key.
 *
 * The token is used for nothing else: never stored, never logged, and not passed further.
 */
export async function deviceExchange(db: Db, input: DeviceExchangeRequest, now: Date): Promise<DeviceLoginResponse> {
  const { clerkToken, deviceName, platform } = parse(deviceExchangeSchema, input);
  // outside the try: a server without its Clerk configuration is a 500 with the reason logged
  const clerk = getClerk();
  let verified: { userId: string } | null;
  try {
    verified = await clerk.verifySessionToken(clerkToken, { authorizedParties: [desktopOrigin()] });
  } catch (err) {
    throw clerkUnavailable('check the session', err);
  }
  if (!verified) throw new AppError('unauthorized', 401);

  let account: ResolvedClerkUser;
  try {
    account = await resolveClerkUser(db, verified.userId, now);
  } catch (err) {
    if (isClerkError(err)) throw clerkUnavailable('read the account', err);
    throw err;
  }
  switch (account.kind) {
    case 'no_user':
      throw new AppError('account_incomplete', 401);
    case 'deactivated':
      throw new AppError('account_deactivated', 401);
    case 'super_admin':
      throw new AppError('seller_account', 401);
    case 'viewer':
      if (account.viewer.companyStatus === 'suspended') throw new AppError('company_suspended', 403);
      return issueDeviceKey(db, account.viewer.userId, { deviceName, platform }, now);
  }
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
      // never 'trial' any more: the trial is the plan, which `me` doesn't carry
      status: row.status satisfies Exclude<MeResponse['company']['status'], 'trial'>,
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

/** An entry as the device asks for it, normalised. */
type WantedEntry = {
  projectId: string;
  taskId: string | null;
  startedAt: Date;
  endedAt: Date | null;
  source: TimeEntry['source'];
};

/**
 * Whether another entry of the member meets [start, end), or starts from `start` on when `end`
 * is null. Only closed entries count, unless `running` is set: a running entry then counts as
 * running from its start on, since it will keep running past whatever the device saw as now.
 */
async function clashes(
  tx: Db,
  viewer: Viewer,
  exceptId: string,
  start: Date,
  end: Date | null,
  running = false,
): Promise<boolean> {
  const endsAfterStart = gt(timeEntries.endedAt, start); // never true for a running entry
  const [row] = await tx
    .select({ id: timeEntries.id })
    .from(timeEntries)
    .where(
      and(
        ownEntries(viewer),
        ne(timeEntries.id, exceptId),
        end ? lt(timeEntries.startedAt, end) : undefined,
        running ? or(isNull(timeEntries.endedAt), endsAfterStart) : endsAfterStart,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Creates or updates the viewer's entry `id` (generated by the client, so retries are safe).
 * Start, member and source are fixed once stored. Entries follow a state machine:
 * - new → running: closes the member's other running timer at this start (at most 24 h after
 *   its own start), marked `takeover`; a running timer that started at or after this one is
 *   `overlap` instead.
 * - new → closed: at most 24 h long, and it may not meet another entry, running ones included.
 *   New entries may not start more than 7 days ago.
 * - running → running: identical, or another project/task. running → closed: the same start;
 *   the end is clamped to 24 h after the start. A new start or source is `validation`.
 * - closed by the server (`takeover`, or `status` from Plan 3): one stop of the same start,
 *   source, project and task that is not later than the stored end ends it there, once
 *   (`settleServerClose`); from then on it is the device's.
 * - closed by its device (`device`, or no reason for older rows): a retry of the request that
 *   closed it, or a stale start, returns it unchanged; anything else is `entry_closed`.
 * Closed entries of the member never overlap (`overlap`).
 * A read-only or suspended company may stop an entry (or retry that stop), and write entries
 * that ended by its first freeze (`frozenAllows`): an offline laptop's queue arriving late.
 * Anything else, a new timer above all, is `company_read_only`.
 */
export async function upsertEntry(
  db: Db,
  viewer: Viewer,
  id: string,
  input: EntryUpsert,
  now: Date,
): Promise<EntryDto> {
  const entryId = parse(idSchema, id).toLowerCase();
  const data = parse(entryUpsertSchema, input);
  // A running entry is never a stop, nor over by the freeze: refused before anything else.
  if (data.endedAt === null && !frozenAllows(viewer, null)) throw readOnly();
  // Manual time is requested and approved on the web (spec 4.3); a device never posts it.
  if (data.source === 'manual') throw validation();
  const wanted: WantedEntry = {
    projectId: data.projectId.toLowerCase(),
    taskId: data.taskId === null ? null : data.taskId.toLowerCase(),
    startedAt: new Date(data.startedAt),
    endedAt: data.endedAt === null ? null : new Date(data.endedAt),
    source: data.source,
  };
  const latest = now.getTime() + CLOCK_SKEW_MS;
  if (wanted.startedAt.getTime() > latest) throw validation();
  if (
    wanted.endedAt &&
    (wanted.endedAt.getTime() <= wanted.startedAt.getTime() || wanted.endedAt.getTime() > latest)
  ) {
    throw validation();
  }

  return db.transaction(async (tx) => {
    await lockMember(tx, viewer.membershipId);
    const current = await companyStateNow(tx, viewer.companyId);
    const [existing] = await tx
      .select()
      .from(timeEntries)
      .where(and(eq(timeEntries.id, entryId), ownEntries(viewer)));
    // A stop changes nothing but the end: same start, source, project and task.
    const isStop =
      existing !== undefined &&
      existing.startedAt.getTime() === wanted.startedAt.getTime() &&
      existing.source === wanted.source &&
      existing.projectId === wanted.projectId &&
      existing.taskId === wanted.taskId;
    if (!(isStop && wanted.endedAt) && !bothAllow(viewer, current, wanted.endedAt)) throw readOnly();
    if (!existing) return createEntry(tx, viewer, entryId, wanted, now);
    if (existing.endedAt) {
      if (isStop && wanted.endedAt && serverClosed(existing)) {
        return settleServerClose(tx, viewer, existing, wanted.endedAt);
      }
      return replayClosed(existing, wanted);
    }
    return updateRunning(tx, viewer, existing, wanted);
  });
}

/** Closed by the server, not by its own device: another device started, or the company status. */
const serverClosed = (e: TimeEntry) => e.closedReason === 'takeover' || e.closedReason === 'status';

/**
 * The owning device's stop of an entry the server closed for it (else a takeover keeps the
 * gap). The device knows when the person really stopped (a stop queued offline, the last sign of
 * life before a sleep or a crash); the server only knows when another device started. Accepted
 * once: it may only shorten the entry, never extend it (a later end is `entry_closed`), and
 * the entry is the device's from then on, so it is immutable like any other closed entry.
 */
async function settleServerClose(
  tx: Db,
  viewer: Viewer,
  existing: TimeEntry,
  wantedEnd: Date,
): Promise<EntryDto> {
  // `upsertEntry` already refused an end at or before the start.
  const endedAt = closingAt(existing.startedAt, wantedEnd);
  if (endedAt.getTime() > existing.endedAt!.getTime()) throw new AppError('entry_closed', 409);
  const [row] = await tx
    .update(timeEntries)
    .set({ endedAt, closedReason: 'device' })
    .where(and(eq(timeEntries.id, existing.id), ownEntries(viewer)))
    .returning();
  return entryDto(row!);
}

/**
 * A closed entry is final on the device API. A retry of the stop that closed it (whose end may
 * have been clamped to 24 h) and a stale start that arrives after its stop both get the stored
 * entry back, with nothing written. Any other change is `entry_closed`.
 */
function replayClosed(existing: TimeEntry, wanted: WantedEntry): EntryDto {
  const sameStart =
    existing.startedAt.getTime() === wanted.startedAt.getTime() && existing.source === wanted.source;
  if (sameStart && !wanted.endedAt) return entryDto(existing);
  if (
    sameStart &&
    wanted.endedAt &&
    existing.projectId === wanted.projectId &&
    existing.taskId === wanted.taskId &&
    closingAt(existing.startedAt, wanted.endedAt).getTime() === existing.endedAt!.getTime()
  ) {
    return entryDto(existing);
  }
  throw new AppError('entry_closed', 409);
}

/** A running entry keeps its start and source; it may switch project or task, and it may stop. */
async function updateRunning(
  tx: Db,
  viewer: Viewer,
  existing: TimeEntry,
  wanted: WantedEntry,
): Promise<EntryDto> {
  if (
    existing.startedAt.getTime() !== wanted.startedAt.getTime() ||
    existing.source !== wanted.source
  ) {
    throw validation();
  }
  const moved = existing.projectId !== wanted.projectId || existing.taskId !== wanted.taskId;
  if (!moved && !wanted.endedAt) return entryDto(existing);
  // Only a new project/task must be open, so archiving a project never strands a running timer on it.
  if (moved) await assertTrackable(tx, viewer, wanted.projectId, wanted.taskId);
  const endedAt = wanted.endedAt && closingAt(existing.startedAt, wanted.endedAt);
  if (endedAt && (await clashes(tx, viewer, existing.id, existing.startedAt, endedAt))) {
    throw overlap();
  }
  const [row] = await tx
    .update(timeEntries)
    .set({ projectId: wanted.projectId, taskId: wanted.taskId, endedAt, closedReason: endedAt ? 'device' : null })
    .where(and(eq(timeEntries.id, existing.id), ownEntries(viewer)))
    .returning();
  return entryDto(row!);
}

async function createEntry(
  tx: Db,
  viewer: Viewer,
  id: string,
  wanted: WantedEntry,
  now: Date,
): Promise<EntryDto> {
  const { startedAt, endedAt } = wanted;
  // Checked before any query, which also keeps absurd instants such as year 0000 away from SQL.
  if (startedAt.getTime() < now.getTime() - MAX_BACKDATE_MS) throw validation();
  if (endedAt && endedAt.getTime() - startedAt.getTime() > MAX_ENTRY_MS) throw validation();
  await assertTrackable(tx, viewer, wanted.projectId, wanted.taskId);

  if (endedAt) {
    if (await clashes(tx, viewer, id, startedAt, endedAt, true)) throw overlap();
  } else {
    if (await clashes(tx, viewer, id, startedAt, null)) throw overlap();
    const [running] = await tx
      .select({ id: timeEntries.id, startedAt: timeEntries.startedAt })
      .from(timeEntries)
      .where(and(ownEntries(viewer), isNull(timeEntries.endedAt)));
    if (running) {
      // Closing it at its own start, or before, would erase it.
      if (running.startedAt.getTime() >= startedAt.getTime()) throw overlap();
      const closeAt = closingAt(running.startedAt, startedAt);
      if (await clashes(tx, viewer, running.id, running.startedAt, closeAt)) throw overlap();
      // Its own device may still say it stopped earlier (`settleServerClose`).
      await tx
        .update(timeEntries)
        .set({ endedAt: closeAt, closedReason: 'takeover' })
        .where(and(eq(timeEntries.id, running.id), ownEntries(viewer)));
    }
  }

  const workDay = attributeWorkDay(
    startedAt,
    await scheduleForMembership(tx, viewer.companyId, viewer.membershipId),
    await timezoneForMembership(tx, viewer.companyId, viewer.membershipId),
  );
  const [row] = await tx
    .insert(timeEntries)
    .values({
      id,
      companyId: viewer.companyId,
      membershipId: viewer.membershipId,
      ...wanted,
      closedReason: endedAt ? 'device' : null,
      workDay,
    })
    .onConflictDoNothing({ target: timeEntries.id })
    .returning();
  // The id is already taken by somebody else's entry; rolls back anything done above.
  if (!row) throw notFound();
  return entryDto(row);
}

export async function getRunningEntry(db: Db, viewer: Viewer): Promise<EntryDto | null> {
  const [row] = await db
    .select()
    .from(timeEntries)
    .where(and(ownEntries(viewer), isNull(timeEntries.endedAt)))
    .limit(1);
  return row ? entryDto(row) : null;
}

/**
 * One of the viewer's entries as stored, for instance to learn where another device closed it
 * (the recovery path of a `block_outside_entry` rejection). Someone else's is `not_found`.
 */
export async function getEntry(db: Db, viewer: Viewer, id: string): Promise<EntryDto> {
  const entryId = parse(idSchema, id).toLowerCase();
  const [row] = await db
    .select()
    .from(timeEntries)
    .where(and(eq(timeEntries.id, entryId), ownEntries(viewer)))
    .limit(1);
  if (!row) throw notFound();
  return entryDto(row);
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
 * Stores every valid block of an upload of up to 50 and names each rejected one by its index
 * (`BlocksUploadResponse`): a block in the future is `validation`, one whose entry isn't the
 * viewer's `not_found`, one that doesn't meet its entry as stored `block_outside_entry` (another
 * device closed the entry while this one was offline). While the company is read-only or
 * suspended, a block whose slot ends after the company froze is `company_read_only`
 * (`frozenAllows`); the ones before it are stored. A request that fails the schema is refused
 * whole, and so is a frozen company's request with no block from before the freeze (403
 * `company_read_only`, as before Plan 3). A block replaces any earlier upload of the same
 * 10-minute slot, including its apps, so re-sending after a lost response is safe.
 */
export async function recordBlocks(
  db: Db,
  viewer: Viewer,
  blocks: BlockUpload[],
  now: Date,
): Promise<BlocksUploadResponse> {
  const batch = parse(blockBatchSchema, blocks);
  const slotEnd = (b: BlockUpload) => new Date(Date.parse(b.blockStart) + BLOCK_MS);
  // A frozen company with nothing in it from before the freeze: refused whole, without the lock.
  if (isFrozen(viewer) && !batch.some((b) => frozenAllows(viewer, slotEnd(b)))) throw readOnly();
  if (batch.length === 0) return { accepted: 0, rejected: [] };
  const entryIds = [...new Set(batch.map((b) => b.entryId.toLowerCase()))];

  return db.transaction(async (tx) => {
    await lockMember(tx, viewer.membershipId);
    const current = await companyStateNow(tx, viewer.companyId);
    const writable = batch.map((b) => bothAllow(viewer, current, slotEnd(b)));
    if (!writable.includes(true)) throw readOnly();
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

    const rejected: BlockRejection[] = [];
    const planned: Array<{ block: BlockUpload; entry: (typeof entries)[number]; blockStart: Date }> =
      [];
    batch.forEach((b, index) => {
      if (!writable[index]) return void rejected.push({ index, code: 'company_read_only' });
      const start = Date.parse(b.blockStart);
      if (start > now.getTime()) return void rejected.push({ index, code: 'validation' });
      const entry = byId.get(b.entryId.toLowerCase());
      if (!entry) return void rejected.push({ index, code: 'not_found' });
      const entryEnd = (entry.endedAt ?? now).getTime();
      if (!(start < entryEnd && start + BLOCK_MS > entry.startedAt.getTime())) {
        return void rejected.push({ index, code: 'block_outside_entry' });
      }
      planned.push({ block: b, entry, blockStart: new Date(start) });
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
    return { accepted: planned.length, rejected };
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
