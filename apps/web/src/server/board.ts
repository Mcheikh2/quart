/**
 * The Today board (spec 4.3, 4.4): each visible person's work day as work/idle/manual segments,
 * their hours, activity and status, the "To do" list and the time axis. Data only; the screen
 * formats.
 *
 * - Every instant is a UTC ISO string. Each member's shift, expected start and late check use
 *   that member's time zone; only the axis is laid out on the viewer's clock.
 * - Set-based: a fixed number of queries (7 for an owner or admin, 8 for a manager), whatever
 *   the number of people.
 */
import { and, asc, eq, gte, inArray, isNull, lt, or } from 'drizzle-orm';
import { DateTime } from 'luxon';
import { BLOCK_SECONDS, shiftWindow } from '@quart/shared';
import type { Viewer } from '@/server/auth/viewer';
import type { Db } from '@/server/db/client';
import {
  activityBlocks,
  companies,
  memberships,
  screenshots,
  teamMembers,
  teams,
  timeEntries,
  users,
} from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { assertCan, visibleMembershipIds } from '@/server/permissions';
import { schedulesForMemberships } from '@/server/schedules';
import {
  BOARD_STATUSES,
  LOW_ACTIVITY_THRESHOLD,
  LOW_ACTIVITY_WINDOW_MINUTES,
  type BoardStatus,
} from '@/server/board-rules';

// Kept here as well, so server code and tests import the board from one place.
export { BOARD_STATUSES, LOW_ACTIVITY_THRESHOLD, LOW_ACTIVITY_WINDOW_MINUTES, type BoardStatus };

export const LATE_GRACE_MINUTES = 15;
export const TODO_LIMIT = 5;
/** Tracked time a row needs in the window before its activity counts as low. */
const LOW_ACTIVITY_MIN_TRACKED_SECONDS = 3600;
/** The axis covers at least 08:00–20:00 of the day on the viewer's clock. */
const AXIS_MIN_START_HOUR = 8;
const AXIS_MIN_END_HOUR = 20;

export interface BoardSegment {
  start: string;
  end: string;
  /**
   * `work` and `idle` split tracked time (desktop, extension) by its activity blocks; `manual` is
   * time someone added by hand, which has no activity to split it.
   */
  kind: 'work' | 'idle' | 'manual';
}

export interface BoardRow {
  membershipId: string;
  name: string;
  /** Oldest team first (the order schedules use); the row is grouped under the first. */
  teams: string[];
  /**
   * `working` when one of the day's entries runs, or, on the board of the current day, when a
   * timer of another work day runs. The other fields count the day's entries only.
   */
  status: BoardStatus;
  segments: BoardSegment[];
  screenshotTimes: string[];
  /** Sum of the day's entries, kept idle included; a running entry counts up to now. */
  workedSeconds: number;
  /**
   * Σ tracked of the day's blocks: the time `activity` is measured over. Less than
   * `workedSeconds` by any manual time, and by tracked time whose blocks haven't arrived yet.
   */
  trackedSeconds: number;
  /** Σ active / Σ tracked of the day's blocks; null when nothing was tracked. */
  activity: number | null;
  /** Start of the member's shift on the day, when the day is one of their work days. */
  expectedStart: string | null;
  /** End of the last entry, when stopped. */
  stoppedAt: string | null;
}

export type TodoItem =
  | { kind: 'late'; membershipId: string; name: string; expectedStart: string }
  | {
      kind: 'low_activity';
      membershipId: string;
      name: string;
      /** Activity over the window. */
      activity: number;
      teamActivity: number;
      /** How long the window's activity covers, up to LOW_ACTIVITY_WINDOW_MINUTES. */
      sinceMinutes: number;
    };

export interface Board {
  day: string;
  /** The viewer's time zone, which the axis and the labels use. */
  timezone: string;
  axis: { start: string; end: string };
  rows: BoardRow[];
  /**
   * The first TODO_LIMIT items, never about the viewer. Late items only on the board of the
   * current day: on another day they are history, not something to follow up.
   */
  todo: TodoItem[];
  /** How many items there are before the cap, so the page can say "and 2 more". */
  todoTotal: number;
  /**
   * On the current day's board, the latest earlier work day with a timer still running (last
   * night's shift, past midnight), whose own board shows that shift's bar. Else null.
   */
  earlierRunningDay: string | null;
  counts: Record<BoardStatus, number>;
  /** Mean of the rows' non-null activities. */
  teamActivity: number | null;
}

const MINUTE_MS = 60_000;
const BLOCK_MS = BLOCK_SECONDS * 1000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

interface Span {
  start: number;
  end: number;
  kind: BoardSegment['kind'];
}

interface Block {
  entryId: string;
  start: number;
  tracked: number;
  active: number;
  idle: number;
}

const isIdle = (b: Block) => b.idle * 2 > b.tracked;
const iso = (ms: number) => new Date(ms).toISOString();

/** Local midnight of `day` in `zone`; a malformed or impossible day is a validation error. */
function parseDay(day: string, zone: string): DateTime {
  const midnight = DAY_PATTERN.test(day) ? DateTime.fromISO(day, { zone }) : null;
  if (!midnight?.isValid) throw new AppError('validation', 422);
  return midnight;
}

/**
 * An entry's segments: its span is worked time, and each of its blocks, cut to the span, marks
 * its part idle when the block is mostly idle. Parts without a block yet (the slot in progress)
 * stay work, so the bar matches `workedSeconds`.
 */
function entrySpans(start: number, end: number, blocks: Block[]): Span[] {
  const spans: Span[] = [];
  let cursor = start;
  for (const b of blocks) {
    const from = Math.max(b.start, cursor);
    const to = Math.min(b.start + BLOCK_MS, end);
    if (to <= from) continue;
    if (from > cursor) spans.push({ start: cursor, end: from, kind: 'work' });
    spans.push({ start: from, end: to, kind: isIdle(b) ? 'idle' : 'work' });
    cursor = to;
  }
  if (cursor < end) spans.push({ start: cursor, end, kind: 'work' });
  return spans;
}

/** Sorted spans with touching neighbours of the same kind joined. */
function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && last.kind === s.kind && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

export async function getBoard(
  db: Db,
  viewer: Viewer,
  opts: { day?: string; now: Date },
): Promise<Board> {
  await assertCan(db, viewer, 'board.view');
  const zone = viewer.timezone;
  const now = opts.now.getTime();
  const day = opts.day ?? DateTime.fromMillis(now, { zone }).toISODate()!;
  const midnight = parseDay(day, zone);
  const companyId = viewer.companyId;

  const ids = await visibleMembershipIds(db, viewer);

  const [people, entryRows, blockRows, shotRows, teamRows, scheduleOf] = await Promise.all([
    db
      .select({
        id: memberships.id,
        status: memberships.status,
        name: users.name,
        // the member's own time zone, else the company's (as timezoneForMembership)
        userZone: users.timezone,
        companyZone: companies.timezone,
      })
      .from(memberships)
      .innerJoin(users, eq(users.id, memberships.userId))
      .innerJoin(companies, eq(companies.id, memberships.companyId))
      .where(and(eq(memberships.companyId, companyId), inArray(memberships.id, ids))),
    // The day's entries, plus a timer running on another work day (at most one per person).
    db
      .select({
        id: timeEntries.id,
        membershipId: timeEntries.membershipId,
        workDay: timeEntries.workDay,
        startedAt: timeEntries.startedAt,
        endedAt: timeEntries.endedAt,
        source: timeEntries.source,
      })
      .from(timeEntries)
      .where(
        and(
          eq(timeEntries.companyId, companyId),
          inArray(timeEntries.membershipId, ids),
          or(eq(timeEntries.workDay, day), isNull(timeEntries.endedAt)),
        ),
      )
      .orderBy(asc(timeEntries.startedAt)),
    db
      .select({
        membershipId: activityBlocks.membershipId,
        entryId: activityBlocks.timeEntryId,
        blockStart: activityBlocks.blockStart,
        tracked: activityBlocks.trackedSeconds,
        active: activityBlocks.activeSeconds,
        idle: activityBlocks.idleSeconds,
      })
      .from(activityBlocks)
      .where(
        and(
          eq(activityBlocks.companyId, companyId),
          inArray(activityBlocks.membershipId, ids),
          eq(activityBlocks.workDay, day),
        ),
      )
      .orderBy(asc(activityBlocks.blockStart)),
    // Screenshots taken inside one of the member's entries of the day.
    db
      .select({ membershipId: screenshots.membershipId, takenAt: screenshots.takenAt })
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
          eq(screenshots.companyId, companyId),
          inArray(screenshots.membershipId, ids),
          isNull(screenshots.deletedAt),
        ),
      )
      .orderBy(asc(screenshots.takenAt)),
    db
      .select({ membershipId: teamMembers.membershipId, name: teams.name })
      .from(teamMembers)
      .innerJoin(
        teams,
        and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
      )
      .where(and(eq(teamMembers.companyId, companyId), inArray(teamMembers.membershipId, ids)))
      .orderBy(asc(teams.createdAt), asc(teams.id)),
    schedulesForMemberships(db, companyId, ids),
  ]);

  const entriesOf = groupBy(entryRows, (e) => e.membershipId);
  const blocksOf = groupBy(blockRows, (b) => b.membershipId);
  const shotsOf = groupBy(shotRows, (s) => s.membershipId);
  const teamsOf = groupBy(teamRows, (t) => t.membershipId);

  // Whether now is on the board's day, on the viewer's clock (false for a past or future day).
  const nowOnDay = now >= midnight.toMillis() && now < midnight.plus({ days: 1 }).toMillis();

  const built: Built[] = [];
  let earlierRunningDay: string | null = null;
  for (const person of people) {
    const own = entriesOf.get(person.id) ?? [];
    // Everything but the status counts the board day's entries only.
    const entries = own.filter((e) => e.workDay === day);
    // A timer of another work day (a night shift from yesterday, a far zone's tomorrow) still
    // means working right now, but only on the board of the day it is now.
    const elsewhere = nowOnDay ? own.filter((e) => e.workDay !== day && !e.endedAt) : [];
    const runningElsewhere = elsewhere.length > 0;
    for (const e of elsewhere) {
      // ISO dates compare as strings; a later day (a far zone's tomorrow) is not a past shift.
      if (e.workDay < day && (earlierRunningDay === null || e.workDay > earlierRunningDay)) {
        earlierRunningDay = e.workDay;
      }
    }
    // Deactivated people stay on the days they worked, and only those.
    if (person.status !== 'active' && entries.length === 0) continue;

    const schedule = scheduleOf.get(person.id) ?? null;
    const memberZone = person.userZone ?? person.companyZone;
    const shift = schedule ? shiftWindow(day, schedule, memberZone) : null;

    const blocks: Block[] = (blocksOf.get(person.id) ?? []).map((b) => ({
      entryId: b.entryId,
      start: b.blockStart.getTime(),
      tracked: b.tracked,
      active: b.active,
      idle: b.idle,
    }));
    const blocksByEntry = groupBy(blocks, (b) => b.entryId);
    const entryStart = new Map<string, number>();
    let workedMs = 0;
    const spans: Span[] = [];
    for (const e of entries) {
      const start = e.startedAt.getTime();
      const end = e.endedAt ? e.endedAt.getTime() : Math.max(start, now);
      entryStart.set(e.id, start);
      workedMs += end - start;
      // Time added by hand is drawn as itself, whole: it has no activity to split it into idle.
      if (e.source === 'manual') spans.push({ start, end, kind: 'manual' });
      else spans.push(...entrySpans(start, end, blocksByEntry.get(e.id) ?? []));
    }
    const merged = mergeSpans(spans);

    const tracked = blocks.reduce((s, b) => s + b.tracked, 0);
    const active = blocks.reduce((s, b) => s + b.active, 0);

    let status: BoardStatus;
    if (runningElsewhere || entries.some((e) => !e.endedAt)) status = 'working';
    else if (entries.length > 0) status = 'stopped';
    else if (!shift) status = 'off';
    else if (now > shift.start.getTime() + LATE_GRACE_MINUTES * MINUTE_MS) status = 'late';
    else status = 'not_started';

    built.push({
      row: {
        membershipId: person.id,
        name: person.name,
        teams: (teamsOf.get(person.id) ?? []).map((t) => t.name),
        status,
        segments: merged.map((s) => ({ start: iso(s.start), end: iso(s.end), kind: s.kind })),
        screenshotTimes: (shotsOf.get(person.id) ?? []).map((s) => s.takenAt.toISOString()),
        workedSeconds: Math.round(workedMs / 1000),
        trackedSeconds: tracked,
        activity: tracked > 0 ? active / tracked : null,
        expectedStart: shift ? shift.start.toISOString() : null,
        stoppedAt:
          status === 'stopped' ? iso(Math.max(...entries.map((e) => e.endedAt!.getTime()))) : null,
      },
      expectedEnd: shift ? shift.end.getTime() : null,
      spans: merged,
      window: recentActivity(blocks, entryStart, now),
    });
  }

  const collator = new Intl.Collator(viewer.locale);
  built.sort(({ row: a }, { row: b }) => {
    const ta = a.teams[0];
    const tb = b.teams[0];
    if (ta !== tb) {
      if (ta === undefined) return 1;
      if (tb === undefined) return -1;
      const byTeam = collator.compare(ta, tb);
      if (byTeam !== 0) return byTeam;
    }
    return (
      BOARD_STATUSES.indexOf(a.status) - BOARD_STATUSES.indexOf(b.status) ||
      collator.compare(a.name, b.name) ||
      a.membershipId.localeCompare(b.membershipId)
    );
  });

  const rows = built.map((b) => b.row);
  const activities = rows.map((r) => r.activity).filter((a): a is number => a !== null);
  const teamActivity = activities.length
    ? activities.reduce((s, a) => s + a, 0) / activities.length
    : null;

  // Nobody needs a To-do about themselves; dropped before the cap so the list stays full.
  const late: Array<Extract<TodoItem, { kind: 'late' }>> = rows
    .filter((r) => nowOnDay && r.status === 'late' && r.membershipId !== viewer.membershipId)
    .map((r) => ({
      kind: 'late' as const,
      membershipId: r.membershipId,
      name: r.name,
      expectedStart: r.expectedStart!,
    }))
    .sort(
      (a, b) =>
        Date.parse(a.expectedStart) - Date.parse(b.expectedStart) ||
        collator.compare(a.name, b.name),
    );
  const low: Array<Extract<TodoItem, { kind: 'low_activity' }>> = built
    .flatMap(({ row, window: w }) =>
      row.membershipId !== viewer.membershipId &&
      w &&
      w.tracked >= LOW_ACTIVITY_MIN_TRACKED_SECONDS &&
      w.activity < LOW_ACTIVITY_THRESHOLD
        ? [
            {
              kind: 'low_activity' as const,
              membershipId: row.membershipId,
              name: row.name,
              activity: w.activity,
              // never null here: this row has tracked time
              teamActivity: teamActivity ?? w.activity,
              sinceMinutes: w.sinceMinutes,
            },
          ]
        : [],
    )
    .sort((a, b) => a.activity - b.activity || collator.compare(a.name, b.name));

  const counts = Object.fromEntries(BOARD_STATUSES.map((s) => [s, 0])) as Record<
    BoardStatus,
    number
  >;
  for (const r of rows) counts[r.status]++;

  const todo = [...late, ...low];
  return {
    day,
    timezone: zone,
    axis: axisFor(midnight, built, nowOnDay ? now : null),
    rows,
    todo: todo.slice(0, TODO_LIMIT),
    todoTotal: todo.length,
    earlierRunningDay,
    counts,
    teamActivity,
  };
}

/** A row with what the axis and the to-do list still need. */
interface Built {
  row: BoardRow;
  expectedEnd: number | null;
  spans: Span[];
  window: TodoWindow | null;
}

interface TodoWindow {
  tracked: number;
  activity: number;
  sinceMinutes: number;
}

/**
 * Activity of the blocks that meet the last LOW_ACTIVITY_WINDOW_MINUTES, and how long that
 * stretch is: from the window's start, or from the first tracked moment if later.
 */
function recentActivity(
  blocks: Block[],
  entryStart: Map<string, number>,
  now: number,
): TodoWindow | null {
  const windowStart = now - LOW_ACTIVITY_WINDOW_MINUTES * MINUTE_MS;
  const recent = blocks.filter((b) => b.start < now && b.start + BLOCK_MS > windowStart);
  const tracked = recent.reduce((s, b) => s + b.tracked, 0);
  if (tracked === 0) return null;
  const active = recent.reduce((s, b) => s + b.active, 0);
  const first = Math.min(...recent.map((b) => Math.max(b.start, entryStart.get(b.entryId) ?? 0)));
  return {
    tracked,
    activity: active / tracked,
    sinceMinutes: Math.round((now - Math.max(windowStart, first)) / MINUTE_MS),
  };
}

/**
 * On the viewer's clock: from the earliest of the expected starts, the segment starts, now and
 * 08:00, floored to the hour, to the latest of the expected ends, the segment ends, now and
 * 20:00, ceiled to the hour, so the now-line always has its place (at 02:00 as at 21:00). `now`
 * is null unless it is on the day itself, so a past day keeps its own hours; a bar still running
 * there reaches now anyway.
 */
function axisFor(
  midnight: DateTime,
  rows: Built[],
  now: number | null,
): { start: string; end: string } {
  const starts = [midnight.set({ hour: AXIS_MIN_START_HOUR }).toMillis()];
  const ends = [midnight.set({ hour: AXIS_MIN_END_HOUR }).toMillis()];
  for (const r of rows) {
    if (r.row.expectedStart) starts.push(Date.parse(r.row.expectedStart));
    if (r.expectedEnd !== null) ends.push(r.expectedEnd);
    for (const s of r.spans) {
      starts.push(s.start);
      ends.push(s.end);
    }
  }
  if (now !== null) {
    starts.push(now);
    ends.push(now);
  }

  const zone = midnight.zone;
  const start = DateTime.fromMillis(Math.min(...starts), { zone }).startOf('hour');
  const last = DateTime.fromMillis(Math.max(...ends), { zone });
  const floor = last.startOf('hour');
  const end = floor.toMillis() === last.toMillis() ? floor : floor.plus({ hours: 1 });
  return { start: iso(start.toMillis()), end: iso(end.toMillis()) };
}
