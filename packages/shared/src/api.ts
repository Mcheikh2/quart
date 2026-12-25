/**
 * The public tracking API (`/api/v1`) used by the desktop app and the browser extension.
 * Request bodies are validated with these schemas on the server; clients can reuse them.
 * Instants are ISO 8601 strings with a zone (`Z` or an offset); the server answers in UTC (`…Z`).
 */
import { z } from 'zod';
import type { Locale } from './i18n';

export const PLATFORMS = ['windows', 'macos', 'chrome', 'edge'] as const;
export type Platform = (typeof PLATFORMS)[number];

const SOURCES = ['desktop', 'extension', 'manual'] as const;

export const MAX_BLOCKS_PER_UPLOAD = 50;
export const MAX_APPS_PER_BLOCK = 100;
export const BLOCK_SECONDS = 600;
const BLOCK_MS = BLOCK_SECONDS * 1000;

/* ---------- types ---------- */

export interface ApiError {
  error: string;
}

/** The device a key is issued to: its name as the person sees it, and its platform. */
export interface DeviceInfo {
  deviceName: string;
  platform: Platform;
}

/**
 * The origin of the desktop's sign-in window (`quart-auth://` through `protocol.handle`, spec
 * §4.2). Clerk writes the origin a session token was made for into its `azp` claim, and
 * `device-exchange` accepts only tokens made for this one (the server's `QUART_DESKTOP_ORIGIN`
 * overrides it, e.g. for a staging build with its own scheme).
 */
export const DEFAULT_DESKTOP_ORIGIN = 'quart-auth://app';

/**
 * Body of `POST /api/v1/auth/device-exchange`: the desktop's sign-in (Plan 3C, spec §4.2). Once
 * Clerk has signed the person in, inside the sign-in window, main sends Clerk's short-lived
 * session token (`session.getToken()`, about a minute) with the device, and gets a Quart device
 * key and `me` back: `DeviceLoginResponse`, the same as the old password sign-in. From there the
 * key alone does everything (sync, the outbox, offline); the Clerk session can end and the key
 * keeps working. The token is used once, never stored, never logged.
 *
 * Errors, each `{ error: code }`, so the app can say why (see `DEVICE_EXCHANGE_ERRORS`):
 * - 422 `validation`: the body (no token, a token over 8192 characters, the device fields). Clerk
 *   is not asked.
 * - 401 `unauthorized`: the token isn't one: garbage, expired, made for another origin (`azp`),
 *   or its Clerk session has ended (signed out, or ended by a password reset). Sign in again.
 * - 401 `account_incomplete`: a genuine Clerk account with no Quart user to sign in as: a sign-up
 *   never finished, or an invitation not accepted yet. "Finish creating your company on the web"
 *   (or accept the invitation there).
 * - 401 `account_deactivated`: the person's membership was deactivated by their company.
 * - 401 `seller_account`: a seller (super-admin) account, which never tracks time.
 * - 403 `company_suspended`: the seller suspended the company: no key; the app shows the suspended
 *   message (`company.suspended`) with the seller's contact address. A read-only company signs in.
 * - 503 `clerk_unavailable`: Clerk did not answer Quart (the token or account check). Nothing was issued;
 *   try again shortly (with a fresh token: this one may have expired by then).
 *
 * The caller has just proven it owns the account, so naming the account's state leaks nothing.
 */
export interface DeviceExchangeRequest extends DeviceInfo {
  clerkToken: string;
}

/** Every error code of `POST /api/v1/auth/device-exchange` (see `DeviceExchangeRequest`). */
export const DEVICE_EXCHANGE_ERRORS = [
  'validation',
  'unauthorized',
  'account_incomplete',
  'account_deactivated',
  'seller_account',
  'company_suspended',
  'clerk_unavailable',
] as const;
export type DeviceExchangeError = (typeof DEVICE_EXCHANGE_ERRORS)[number];

/**
 * Body of `POST /api/v1/auth/device-code`: the Rust desktop's sign-in, through the person's own
 * browser (RFC 8252, with PKCE, RFC 7636). The app opens `/connect` with the SHA-256 of a secret it
 * keeps (the `challenge`); the page hands a single-use `code` back to the app on 127.0.0.1; the app
 * sends the code with the secret itself (the `verifier`) and gets a Quart device key and `me`
 * (`DeviceLoginResponse`). The computer's name and platform are the ones the person saw on the page.
 *
 * Errors, each `{ error: code }`:
 * - 422 `validation`: the body (see `deviceCodeSchema`).
 * - 401 `unauthorized`: the code is unknown, already used, over 2 minutes old or was made for
 *   another verifier, or the person can no longer track (deactivated since). One answer for all of
 *   them: whoever holds a code but not its verifier learns nothing.
 * - 403 `company_suspended`: the seller suspended the company: no key.
 */
export interface DeviceCodeRequest {
  code: string;
  verifier: string;
}

export interface TrackingSettings {
  screenshotsPer10Min: 0 | 1 | 2 | 3;
  blurScreenshots: boolean;
  idleMinutes: number;
  trackWindowTitles: boolean;
  trackFullUrls: boolean;
}

export interface TrackingProject {
  id: string;
  name: string;
  tasks: Array<{ id: string; name: string }>;
}

export interface MeResponse {
  user: { id: string; name: string; email: string; locale: Locale };
  membership: { id: string; role: 'owner' | 'admin' | 'manager' | 'employee' };
  company: {
    id: string;
    name: string;
    timezone: string;
    /**
     * Whether the company may track: `read_only` and `suspended` can't. The server no longer
     * sends `'trial'` (Plan 3): the trial is now the company's plan, so a company on trial is
     * `'active'`. The member stays because desktops built before Plan 3 know it and handle it as
     * a company that tracks, so clients keep accepting it.
     */
    status: 'trial' | 'active' | 'read_only' | 'suspended';
    tracking: TrackingSettings;
  };
  /** Active projects with their active tasks. */
  projects: TrackingProject[];
}

/**
 * A new device key (200): the token and the person's `me`. Since Plan 3C it is issued once the
 * person's identity is proven through Clerk: `POST /api/v1/auth/device-exchange`, or `device-code`
 * for a sign-in through the browser; their errors are listed on `DeviceExchangeRequest` and
 * `DeviceCodeRequest`. The key is the bearer token of every other `/api/v1`
 * route; it lasts 180 days, renewed as it is used, until it is revoked. A read-only company still
 * signs in; its writes follow the rule in EntryUpsert.
 */
export interface DeviceLoginResponse {
  token: string;
  me: MeResponse;
}

/**
 * Body of `PUT /api/v1/entries/:id`; the id is generated by the client, which makes retries safe.
 *
 * Switching project or task while the timer runs: PUT a NEW entry id, starting at the moment of
 * the switch. The server closes the running entry at that instant, so the time before the switch
 * stays on the old project. Re-labelling the running entry (the same id with another projectId)
 * moves the whole entry, the time before the switch included, to the new project.
 *
 * Closed entries are final: a retry of the stop that closed it (or a stale start) returns it
 * unchanged, and any other change is 409 `entry_closed`. One exception, for entries the server
 * closed rather than their own device:
 * - a takeover: a new running entry closes the person's other running entry at its start (the
 *   person started a timer on another device, or in the extension);
 * - a status change: from Plan 3, suspending a company or making it read-only closes its
 *   running entries.
 * The device may know the person stopped earlier: a stop it queued offline, or the last sign of
 * life before a sleep, a crash, a shutdown or an idle span nobody answered. So ONE stop of such
 * an entry from the device (the same start, source, project and task, with `endedAt` after the
 * start and not later than the stored end) is accepted, also while the company is read-only:
 * the entry then ends there, and is the device's like any other closed entry. A stop later than
 * the stored end is `entry_closed`: the server never extends an entry this way.
 *
 * While the company is read-only or suspended (`me.company.status`), writes are 403
 * `company_read_only`, with two exceptions:
 * - a stop, as above;
 * - work done before the company froze: an entry that ended at or before the moment the company
 *   stopped being active, so a queue filled offline still arrives. That is the first freeze: a
 *   later switch between read-only and suspended doesn't move it, because work after it was done
 *   while tracking was already stopped. Blocks and screenshots follow the same rule by the end of
 *   their 10-minute slot (BlockRejection, ScreenshotUploadRequest).
 * A running entry is never accepted then: the freeze closed the running ones.
 */
export interface EntryUpsert {
  projectId: string;
  taskId: string | null;
  startedAt: string;
  /** null while the timer runs */
  endedAt: string | null;
  source: 'desktop' | 'extension' | 'manual';
}

/** `GET /api/v1/entries/:id` and every PUT's answer: the entry as the server stored it. */
export type EntryDto = EntryUpsert & { id: string; workDay: string };

/** `GET /api/v1/entries/running` */
export interface RunningEntryResponse {
  entry: EntryDto | null;
}

export interface AppUsageUpload {
  kind: 'app' | 'domain';
  name: string;
  title?: string | null;
  seconds: number;
}

/**
 * One 10-minute block of `POST /api/v1/blocks`. Only counts of seconds with input are sent,
 * never what was typed.
 *
 * - The block must meet its entry: start before the entry's end (now, while it runs) and end
 *   after its start. It may not start in the future.
 * - One block per member per 10-minute slot: blocks are stored by (member, blockStart), whatever
 *   the entry, so a later upload of a slot replaces the earlier one, apps included. The last
 *   upload wins; re-sending after a lost response is safe.
 * - A slot shared by two entries (a project switch inside it, see EntryUpsert) still holds one
 *   block: send it once, with the whole slot's counts, for the entry running at its end.
 * - Each block is accepted or rejected on its own; see BlocksUploadResponse.
 */
export interface BlockUpload {
  entryId: string;
  /** On a 10-minute UTC boundary. */
  blockStart: string;
  trackedSeconds: number;
  activeSeconds: number;
  keyboardSeconds: number;
  mouseSeconds: number;
  idleSeconds: number;
  apps: AppUsageUpload[];
}

/** Body of `POST /api/v1/blocks`. */
export interface BlocksUploadRequest {
  blocks: BlockUpload[];
}

/**
 * Why one block of an upload was not stored:
 * - `block_outside_entry`: the block doesn't meet its entry as the server stores it, typically
 *   because another device closed the entry while this one was offline (starting a new timer
 *   closes the running one), or because the entry was clamped to 24 h.
 * - `validation`: the block starts in the future (the device clock is ahead).
 * - `not_found`: no entry of this person has this id (not created yet, or someone else's).
 * - `company_read_only`: the company is read-only or suspended, and the block's 10-minute slot
 *   ends after the moment it stopped being active (see EntryUpsert). Slots that ended by then
 *   are still stored.
 */
export const BLOCK_REJECTION_CODES = [
  'block_outside_entry',
  'validation',
  'not_found',
  'company_read_only',
] as const;
export type BlockRejectionCode = (typeof BLOCK_REJECTION_CODES)[number];

export interface BlockRejection {
  /** Position of the block in the request's `blocks`. */
  index: number;
  code: BlockRejectionCode;
}

/**
 * Answer of `POST /api/v1/blocks` (200): every valid block is stored, each rejected one is
 * listed by its index. A whole-request error is only for the request itself: 422 `validation`
 * when the body is too big or doesn't match the schema (more than 50 blocks, a slot twice, a
 * block off the 10-minute grid, more active than tracked seconds…), 401, or 403
 * `company_read_only` when the company is read-only or suspended and no block of the request
 * ended by the time it stopped being active (an empty request included).
 *
 * What the client does with rejected blocks:
 * - `block_outside_entry`: first `GET /api/v1/entries/running`. If that entry meets the block
 *   (a screenshot deletion split or trimmed the timer, see ScreenshotDeleteResponse), adopt it
 *   and resend the block and the later queued ones under its id. Otherwise drop the block, then
 *   `GET /api/v1/entries/:id` for the entry's stored `endedAt` and drop any other queued block
 *   that starts at or after it. Don't retry them.
 * - `not_found`: PUT the entry first if it is still queued, then retry; otherwise drop the block.
 * - `validation`: keep the block and retry once its slot has started (fix the clock).
 * - `company_read_only`: drop the block. Its time is after the company froze, which the server
 *   never takes, even once the company is active again (the freeze closed its entry).
 */
export interface BlocksUploadResponse {
  accepted: number;
  rejected: BlockRejection[];
}

/** Body of `POST /api/v1/heartbeat`. */
export interface HeartbeatRequest {
  platform: Platform;
}

/** Largest full screenshot (WebP, at most 1920 px wide) the server accepts, in bytes. */
export const MAX_SCREENSHOT_BYTES = 2_000_000;
/** Largest thumbnail (WebP, 320 px wide), in bytes. */
export const MAX_THUMB_BYTES = 200_000;

/**
 * Screenshots reach the server in three steps, so the image bytes never pass through the API:
 * 1. `POST /api/v1/screenshots/upload-url` with a `ScreenshotUploadRequest` (the client-generated
 *    `screenshotId`, the 10-minute `blockStart`, the `takenAt` instant, both byte sizes and
 *    whether the image is `blurred`). The answer holds two signed links, valid for 10 minutes.
 *    Errors: 403 `screenshots_disabled`
 *    (the company setting is 0), 403 `company_read_only` (the company is read-only or
 *    suspended, and the block ends after the company stopped being active; one that ended by
 *    then, with `takenAt` in it, still goes through both steps), 409 `screenshot_limit` (the block
 *    already holds the allowed count), 409 `screenshot_registered` (this id is already
 *    stored with the same block and instant: skip the upload and call register, which is idempotent
 *    and returns the screenshot; no links are ever issued for a stored id), 422 `validation`
 *    (also a stored or deleted id with another payload; `takenAt` outside the block or outside
 *    every entry of the person, in the future, sizes above the limits; an image not `blurred`
 *    while the company blurs screenshots), 404 `not_found` (the id belongs to someone else).
 * 2. `PUT` the WebP bytes to each link, sending the returned headers as they are.
 * 3. `POST /api/v1/screenshots` with a `ScreenshotRegisterRequest`. The server derives the storage
 *    keys itself, checks that both objects exist and fit the limits (422 `validation` otherwise),
 *    and stores the row. Registering the same id with the same payload again is safe and returns
 *    the same `ScreenshotDto`.
 *
 * Blurring is enforced by the server: while the company's `blurScreenshots` is on, a new
 * screenshot that isn't `blurred` is refused at both steps with 422 `validation` (the client
 * drops it), whatever settings the client last fetched. One already stored stays.
 * `GET /api/v1/screenshots?day=YYYY-MM-DD` lists the person's own screenshots of a work day.
 * `DELETE /api/v1/screenshots/:id` deletes one, with its 10-minute slot of time: see
 * ScreenshotDeleteResponse.
 */
export interface ScreenshotUploadRequest {
  /** Client-generated UUID, also the id of the stored screenshot. */
  screenshotId: string;
  /** On a 10-minute UTC boundary. */
  blockStart: string;
  /** In [blockStart, blockStart + 10 min), inside one of the person's entries. */
  takenAt: string;
  bytes: number;
  thumbBytes: number;
  /** The image was blurred on the device. Leaving it out counts as false. */
  blurred?: boolean;
}

export interface SignedUpload {
  url: string;
  headers: Record<string, string>;
}

export interface ScreenshotUploadResponse {
  upload: SignedUpload;
  thumbUpload: SignedUpload;
}

export interface ScreenshotRegisterRequest {
  screenshotId: string;
  blockStart: string;
  takenAt: string;
  blurred: boolean;
}

export interface ScreenshotDto {
  id: string;
  blockStart: string;
  takenAt: string;
  blurred: boolean;
  /** Signed link to the thumbnail, valid for 5 minutes. */
  thumbUrl: string;
  /** The person may delete it: their current work day, and its block has ended. */
  deletable: boolean;
}

/**
 * Answer of `DELETE /api/v1/screenshots/:id` (200). The person deletes their own screenshot,
 * and its whole 10-minute slot [blockStart, blockStart + 10 min) is cut out of their entries of
 * that work day, so it isn't counted as worked time. The slot's activity block and apps go too,
 * and so does every other screenshot of the block taken on that work day. Allowed while the
 * company is read-only.
 *
 * How the entries change: an entry inside the slot is deleted; one that starts or ends in it is
 * trimmed (a running entry trimmed at its start keeps its id but gets a new `startedAt`); one
 * that spans the slot is cut in two: its id ends at the slot's start, and a new entry with a
 * server-generated id starts at the slot's end with the same project, task, source and end.
 * When the cut entry was running, the new one is the running timer.
 *
 * What the client does with the answer: replace its copies of `entries`, forget
 * `deletedEntryIds`, and keep timing under `runningEntryId`. Queued blocks that start at or
 * after the slot's end go to the entry that now holds them; the slot's own block is not sent
 * again (the server would refuse it as `block_outside_entry`).
 *
 * If the answer is lost: a retried DELETE of a screenshot this device deleted returns 404. The
 * client then calls `GET /api/v1/entries/running` and adopts that entry (its id and
 * `startedAt`; null means no timer runs) before it sends anything more for its old running
 * entry. It does the same whenever a PUT of its running entry answers it closed or fails with
 * 409 `entry_closed` or 422 `validation`, since a deletion may have closed or trimmed it.
 *
 * Errors: 404 `not_found` (not the person's, unknown, or already deleted), 409
 * `screenshot_block_open` (its block hasn't ended), 409 `screenshot_locked` (not the person's
 * current work day), 422 `validation` (the id is not an id).
 */
export interface ScreenshotDeleteResponse {
  /** Worked time taken out; less than 600 when the slot wasn't fully worked. */
  removedSeconds: number;
  /** The entries that changed, as stored now, oldest first; deleted ones are left out. */
  entries: EntryDto[];
  /** Ids of the entries deleted whole, because they lay inside the slot; `[]` when none. */
  deletedEntryIds?: string[];
  /** The person's running entry after the change, or null when no timer runs. */
  runningEntryId: string | null;
}

/** `GET /api/v1/me/summary`: the person's own totals. */
export interface OwnSummary {
  today: { workDay: string; workedSeconds: number; activity: number | null };
  /** The ISO week (Monday first) of the current work day, in the person's time zone. */
  week: { workedSeconds: number };
}

/* ---------- schemas ---------- */

/** Any 8-4-4-4-12 hex id, as Postgres accepts it. */
export const idSchema = z.guid();
const instant = z.iso.datetime({ offset: true });

const deviceInfoShape = {
  deviceName: z.string().trim().min(1).max(120),
  platform: z.enum(PLATFORMS),
};

/** The device fields of a key request: the name trimmed, 1 to 120 characters; a known platform. */
export const deviceInfoSchema: z.ZodType<DeviceInfo> = z.object(deviceInfoShape);

/** A Clerk session token is a JWT of a kilobyte or two; anything far longer isn't one. */
const MAX_CLERK_TOKEN_LENGTH = 8192;

/** `POST /api/v1/auth/device-exchange`: a Clerk session token (1 to 8192 characters) and the device. */
export const deviceExchangeSchema: z.ZodType<DeviceExchangeRequest> = z.object({
  clerkToken: z.string().min(1).max(MAX_CLERK_TOKEN_LENGTH),
  ...deviceInfoShape,
});

/** 32 bytes in base64url: how the browser sign-in writes its code, its secrets and a SHA-256. */
export const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/;

/** `POST /api/v1/auth/device-code`: the code and the verifier, 43 characters of base64url each. */
export const deviceCodeSchema: z.ZodType<DeviceCodeRequest> = z.object({
  code: z.string().regex(BASE64URL_32_BYTES),
  verifier: z.string().regex(BASE64URL_32_BYTES),
});

export const entryUpsertSchema: z.ZodType<EntryUpsert> = z.object({
  projectId: idSchema,
  taskId: idSchema.nullable(),
  startedAt: instant,
  endedAt: instant.nullable(),
  source: z.enum(SOURCES),
});

const seconds = z.number().int().min(0).max(BLOCK_SECONDS);

const appUsageSchema: z.ZodType<AppUsageUpload> = z.object({
  kind: z.enum(['app', 'domain']),
  name: z.string().trim().min(1).max(2048),
  title: z.string().max(1024).nullable().optional(),
  seconds,
});

export const blockUploadSchema: z.ZodType<BlockUpload> = z
  .object({
    entryId: idSchema,
    blockStart: instant.refine((s) => Date.parse(s) % BLOCK_MS === 0, {
      message: 'blockStart must be on a 10-minute UTC boundary',
    }),
    trackedSeconds: seconds,
    activeSeconds: seconds,
    keyboardSeconds: seconds,
    mouseSeconds: seconds,
    idleSeconds: seconds,
    apps: z.array(appUsageSchema).max(MAX_APPS_PER_BLOCK),
  })
  .refine(
    (b) =>
      b.activeSeconds <= b.trackedSeconds &&
      b.keyboardSeconds <= b.trackedSeconds &&
      b.mouseSeconds <= b.trackedSeconds &&
      b.idleSeconds <= b.trackedSeconds,
    { message: 'activity seconds cannot exceed tracked seconds' },
  );

/** Up to 50 blocks, each 10-minute slot at most once. */
export const blockBatchSchema: z.ZodType<BlockUpload[]> = z
  .array(blockUploadSchema)
  .max(MAX_BLOCKS_PER_UPLOAD)
  .refine((blocks) => new Set(blocks.map((b) => Date.parse(b.blockStart))).size === blocks.length, {
    message: 'duplicate blockStart',
  });

export const blocksUploadSchema: z.ZodType<BlocksUploadRequest> = z.object({
  blocks: blockBatchSchema,
});

export const heartbeatSchema: z.ZodType<HeartbeatRequest> = z.object({
  platform: z.enum(PLATFORMS),
});

const onBlockGrid = instant.refine((s) => Date.parse(s) % BLOCK_MS === 0, {
  message: 'blockStart must be on a 10-minute UTC boundary',
});

export const screenshotUploadSchema: z.ZodType<ScreenshotUploadRequest> = z.object({
  screenshotId: idSchema,
  blockStart: onBlockGrid,
  takenAt: instant,
  bytes: z.number().int().min(1).max(MAX_SCREENSHOT_BYTES),
  thumbBytes: z.number().int().min(1).max(MAX_THUMB_BYTES),
  blurred: z.boolean().optional(),
});

export const screenshotRegisterSchema: z.ZodType<ScreenshotRegisterRequest> = z.object({
  screenshotId: idSchema,
  blockStart: onBlockGrid,
  takenAt: instant,
  blurred: z.boolean(),
});
