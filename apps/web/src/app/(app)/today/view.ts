/**
 * Pure helpers for the Today screen: which day it shows and its neighbours, and what it draws from
 * a Board (positions along the time axis, the ruler's marks, hour labels, the status counts and the
 * day's totals, the name and team filters, the row notes, the link to a shift still running). No
 * React, no I/O.
 *
 * The filters run in the browser (TodayFilter.tsx), so this module loads nothing from board.ts at
 * run time: its values come from board-rules.ts, and board.ts only lends it types.
 */
import { DateTime } from 'luxon';
import {
  formatClock,
  formatDuration,
  formatLongDate,
  formatPercent,
  t,
  type Locale,
  type MessageKey,
} from '@quart/shared';
import type { BoardRow } from '@/server/board';
import { BOARD_STATUSES, LOW_ACTIVITY_THRESHOLD, type BoardStatus } from '@/server/board-rules';
import { plural } from '../plural';

/** How far back `/today?day=` reaches, in days. */
export const MAX_DAYS_BACK = 7;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** The viewer's date at `now`, as YYYY-MM-DD. */
export function todayIn(now: Date, zone: string): string {
  return DateTime.fromJSDate(now, { zone }).toISODate()!;
}

/**
 * The day `/today?day=` shows: the one asked for when it is a real date from today back to
 * MAX_DAYS_BACK days ago on the viewer's clock, else today. Never throws.
 */
export function boardDay(raw: unknown, now: Date, zone: string): string {
  const today = todayIn(now, zone);
  if (typeof raw !== 'string' || !DAY_PATTERN.test(raw)) return today;
  // An impossible date such as 2026-02-30 is invalid; a valid one reads back as itself.
  const asked = DateTime.fromISO(raw, { zone });
  if (!asked.isValid || asked.toISODate() !== raw) return today;
  const earliest = DateTime.fromISO(today, { zone }).minus({ days: MAX_DAYS_BACK }).toISODate()!;
  // ISO dates compare as strings.
  return raw >= earliest && raw <= today ? raw : today;
}

/**
 * The days either side of `day` that the board can show (from `today` back to `maxDaysBack` days
 * ago), as YYYY-MM-DD, or null at either end. Plain calendar dates: no clock, no DST.
 */
export function dayNav(
  day: string,
  today: string,
  maxDaysBack: number,
): { prev: string | null; next: string | null; isToday: boolean } {
  const at = DateTime.fromISO(day, { zone: 'utc' });
  const earliest = DateTime.fromISO(today, { zone: 'utc' }).minus({ days: maxDaysBack }).toISODate()!;
  const prev = at.minus({ days: 1 }).toISODate()!;
  const next = at.plus({ days: 1 }).toISODate()!;
  // ISO dates compare as strings.
  return {
    prev: prev >= earliest ? prev : null,
    next: next <= today ? next : null,
    isToday: day === today,
  };
}

/** The address of a day's board: today's is the plain page. */
export function dayHref(day: string, today: string): string {
  return day === today ? '/today' : `/today?day=${day}`;
}

/**
 * The line on today's board that leads to an earlier day whose timer still runs: "Le poste de
 * nuit d'hier est encore en cours — voir" for yesterday, the date for an older day. Null when
 * there is none, or when the board can't show that day.
 */
export function earlierShiftLink(
  locale: Locale,
  day: string | null,
  now: Date,
  zone: string,
): { href: string; text: string } | null {
  if (day === null || boardDay(day, now, zone) !== day) return null;
  const yesterday = DateTime.fromISO(todayIn(now, zone), { zone }).minus({ days: 1 }).toISODate();
  let text: string;
  if (day === yesterday) {
    text = t(locale, 'today.nightShift');
  } else {
    const date = formatLongDate(locale, day);
    // Inside a French sentence the weekday takes no capital.
    const inline = locale === 'fr' ? date.charAt(0).toLowerCase() + date.slice(1) : date;
    text = t(locale, 'today.earlierShift', { date: inline });
  }
  return { href: `/today?day=${day}`, text };
}

/** "et 2 autres" / "and 2 more" under a To do list that shows `shown` of `total`, else null. */
export function todoMore(locale: Locale, shown: number, total: number): string | null {
  const rest = total - shown;
  return rest > 0 ? plural(locale, rest, 'today.todoMore.one', 'today.todoMore.many') : null;
}

export interface Axis {
  start: string;
  end: string;
}

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const QUARTER_MS = 15 * MINUTE_MS;
/** Hour labels this close to the now-line give way to its time tag. */
export const NOW_CLEARANCE_MINUTES = 45;
/** …or this share of the axis, when more: the tag keeps its width as the hours get narrower. */
const NOW_CLEARANCE_SHARE = 0.06;
/** Labels are spaced so that about this many fit across the axis. */
const MAX_LABELS = 8;

function bounds(axis: Axis) {
  const start = Date.parse(axis.start);
  const end = Date.parse(axis.end);
  return { start, end, span: Math.max(1, end - start) };
}

/** Whole hours the axis covers: one hour line each. */
export function axisHours(axis: Axis): number {
  const { start, end } = bounds(axis);
  return Math.max(1, Math.round((end - start) / HOUR_MS));
}

/** Where an instant falls along the axis, as a percentage clamped to 0–100. */
export function axisPct(axis: Axis, instant: string): number {
  const { start, span } = bounds(axis);
  const pct = ((Date.parse(instant) - start) / span) * 100;
  return Math.min(100, Math.max(0, pct));
}

/** A span as left and width percentages, clipped to the axis. */
export function spanBox(axis: Axis, start: string, end: string): { left: number; width: number } {
  const left = axisPct(axis, start);
  return { left, width: Math.max(0, axisPct(axis, end) - left) };
}

/** The now-line's position, or null when now is not on the axis. */
export function nowPct(axis: Axis, now: string | null): number | null {
  if (now === null) return null;
  const { start, end } = bounds(axis);
  const at = Date.parse(now);
  if (at < start || at > end) return null;
  return axisPct(axis, now);
}

export interface QuarterTick {
  pct: number;
  kind: 'hour' | 'half' | 'quarter';
}

/**
 * The ruler's marks: one every quarter of an hour on the viewer's clock, both ends included, long
 * on the hour, middle on the half hour, short on the quarters. They step in real time, so a DST
 * change skips (or repeats) an hour of marks instead of stretching it; every time zone is offset
 * by whole quarters of an hour, so local quarter-hours stay on the step. Labels are hourTicks'.
 */
export function quarterTicks(axis: Axis, timezone: string): QuarterTick[] {
  const { start, end, span } = bounds(axis);
  // the first local quarter-hour at or after the start
  const first = DateTime.fromMillis(start, { zone: timezone });
  const into = (first.minute % 15) * MINUTE_MS + first.second * 1000 + first.millisecond;
  const ticks: QuarterTick[] = [];
  for (let ms = into === 0 ? start : start + QUARTER_MS - into; ms <= end; ms += QUARTER_MS) {
    const minute = DateTime.fromMillis(ms, { zone: timezone }).minute;
    const kind = minute === 0 ? 'hour' : minute === 30 ? 'half' : 'quarter';
    ticks.push({ pct: ((ms - start) / span) * 100, kind });
  }
  return ticks;
}

export interface HourTick {
  pct: number;
  label: string;
}

/**
 * Hour labels on the viewer's clock: every second hour (more apart on a long axis), on hours
 * that divide by the step so they read 08:00, 10:00…, and none within 45 minutes of now (6 % of
 * the axis on a long one).
 */
export function hourTicks(axis: Axis, timezone: string, now: string | null): HourTick[] {
  const hours = axisHours(axis);
  const step = Math.max(2, Math.ceil(hours / MAX_LABELS));
  const { start, span } = bounds(axis);
  const nowMs = now === null ? null : Date.parse(now);
  const clearance = Math.max(NOW_CLEARANCE_MINUTES * MINUTE_MS, span * NOW_CLEARANCE_SHARE);
  const ticks: HourTick[] = [];
  for (let k = 0; k <= hours; k++) {
    const ms = start + k * HOUR_MS;
    if (DateTime.fromMillis(ms, { zone: timezone }).hour % step !== 0) continue;
    if (nowMs !== null && Math.abs(ms - nowMs) <= clearance) continue;
    ticks.push({ pct: ((ms - start) / span) * 100, label: formatClock(new Date(ms), timezone) });
  }
  return ticks;
}

/** How many rows have each status, every status listed (zero included). */
export function statusCounts(rows: BoardRow[]): Record<BoardStatus, number> {
  const counts = Object.fromEntries(BOARD_STATUSES.map((s) => [s, 0])) as Record<
    BoardStatus,
    number
  >;
  for (const r of rows) counts[r.status]++;
  return counts;
}

/**
 * The rows' totals: the time tracked ("30 h 34", every entry, manual time included), and their
 * activity averaged over the time it was measured over (`trackedSeconds`, the activity blocks), so
 * the result is Σ active / Σ measured of all the rows ("72 %"). Manual time, and tracked time
 * whose blocks haven't arrived, count in the hours but weigh nothing. Null when nothing was
 * measured.
 */
export function daySummary(locale: Locale, rows: BoardRow[]): { hours: string; activity: string | null } {
  let seconds = 0;
  let weight = 0;
  let active = 0;
  for (const r of rows) {
    seconds += r.workedSeconds;
    if (r.activity !== null && r.trackedSeconds > 0) {
      weight += r.trackedSeconds;
      active += r.activity * r.trackedSeconds;
    }
  }
  return {
    hours: formatDuration(locale, seconds),
    activity: weight > 0 ? formatPercent(locale, active / weight) : null,
  };
}

/** Lower case, accents dropped: "Éloïse" reads "eloise". */
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * The rows the filters keep, in board order: those in `team` (any of their teams, by name) whose
 * name holds `query`, ignoring case and accents. No team and a blank query keep every row.
 */
export function filterRows(
  rows: BoardRow[],
  filter: { team: string | null; query: string },
): BoardRow[] {
  const query = fold(filter.query.trim());
  return rows.filter(
    (r) =>
      (filter.team === null || r.teams.includes(filter.team)) &&
      (query === '' || fold(r.name).includes(query)),
  );
}

/** The teams of the rows, each once, A to Z in the viewer's language: the team filter's choices. */
export function teamNames(rows: BoardRow[], locale: Locale): string[] {
  const collator = new Intl.Collator(locale);
  return [...new Set(rows.flatMap((r) => r.teams))].sort(collator.compare);
}

/** A no-break space, written as an escape so an editor cannot turn it into a plain one. */
const NBSP = '\u00a0';

/** The low-activity window inside a sentence: "2 h", "1 h 35", "45 min" (no-break spaces). */
export function formatSince(locale: Locale, minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  const mm = String(m).padStart(2, '0');
  let text: string;
  if (h === 0) text = `${m} min`;
  else if (locale === 'fr') text = m === 0 ? `${h} h` : `${h} h ${mm}`;
  else text = m === 0 ? `${h}h` : `${h}h ${mm}m`;
  return text.replace(/ /g, NBSP);
}

/** Red when the percentage shown is under the threshold, so colour and number agree. */
export function isLowActivity(activity: number): boolean {
  return Math.round(activity * 100) < Math.round(LOW_ACTIVITY_THRESHOLD * 100);
}

/** First letters of the first and last words: "Malek Chebbi" → "MC". */
export function initials(name: string): string {
  const words = name.normalize('NFC').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  const first = Array.from(words[0]!)[0] ?? '';
  const last = words.length > 1 ? (Array.from(words.at(-1)!)[0] ?? '') : '';
  return (first + last).toLocaleUpperCase();
}

/**
 * A message split around its {placeholders}, each replaced by its value (a React node, for
 * instance). Unknown placeholders stay as text.
 */
export function fillParts<T>(template: string, vars: Record<string, T>): Array<string | T> {
  const out: Array<string | T> = [];
  let last = 0;
  for (const m of template.matchAll(/\{(\w+)\}/g)) {
    const name = m[1]!;
    if (!(name in vars)) continue;
    if (m.index > last) out.push(template.slice(last, m.index));
    out.push(vars[name]!);
    last = m.index + m[0].length;
  }
  if (last < template.length) out.push(template.slice(last));
  return out;
}

export type RowNote = { kind: 'late' | 'start' | 'stopped'; at: string };

/**
 * The note written on a row's track. The viewer's own row never warns them about themselves:
 * it only says when they stopped.
 */
export function rowNote(row: BoardRow, viewerMembershipId: string): RowNote | null {
  if (row.status === 'stopped' && row.stoppedAt) return { kind: 'stopped', at: row.stoppedAt };
  if (row.membershipId === viewerMembershipId || !row.expectedStart) return null;
  if (row.status === 'late') return { kind: 'late', at: row.expectedStart };
  if (row.status === 'not_started') return { kind: 'start', at: row.expectedStart };
  return null;
}

const NOTE_KEYS: Record<RowNote['kind'], MessageKey> = {
  late: 'today.lateNote',
  start: 'today.startNote',
  stopped: 'today.stoppedNote',
};

/** A row note as written on the track: "Arrêt à 11:54", on the viewer's clock. */
export function noteText(locale: Locale, note: RowNote, timezone: string): string {
  return t(locale, NOTE_KEYS[note.kind], { time: formatClock(note.at, timezone) });
}

const STATUS_KEYS: Record<BoardStatus, MessageKey> = {
  working: 'today.a11y.status.working',
  stopped: 'today.a11y.status.stopped',
  late: 'today.a11y.status.late',
  not_started: 'today.a11y.status.notStarted',
  off: 'today.a11y.status.off',
};

/** A status by name: "Au travail", "En retard"… */
export function statusLabel(locale: Locale, status: BoardStatus): string {
  return t(locale, STATUS_KEYS[status]);
}

/**
 * What a screen reader hears for a row instead of the drawing: "Karim Haddad, Support. Arrêt à
 * 11:54. Temps travaillé : 3 h 54, activité 62 %." A stop time stands in for the status; other
 * notes follow it.
 */
export function rowSummary(
  locale: Locale,
  row: BoardRow,
  opts: { timezone: string; viewerMembershipId: string },
): string {
  const team = row.teams.length ? row.teams.join(', ') : t(locale, 'today.noTeam');
  const note = rowNote(row, opts.viewerMembershipId);
  const sentences = [`${row.name}, ${team}`];
  if (note?.kind === 'stopped') {
    sentences.push(noteText(locale, note, opts.timezone));
  } else {
    sentences.push(statusLabel(locale, row.status));
    if (note) sentences.push(noteText(locale, note, opts.timezone));
  }
  let worked = t(locale, 'today.a11y.worked', {
    duration: formatDuration(locale, row.workedSeconds),
  });
  if (row.activity !== null) {
    worked += `, ${t(locale, 'today.activity', { value: formatPercent(locale, row.activity) })}`;
  }
  sentences.push(worked);
  return `${sentences.join('. ')}.`;
}

/** Nobody but the viewer on the board: a company that has just signed up. */
export function isAlone(rows: BoardRow[], viewerMembershipId: string): boolean {
  return rows.every((r) => r.membershipId === viewerMembershipId);
}
