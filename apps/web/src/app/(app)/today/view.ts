/**
 * Pure helpers for the Today screen: which day it shows, and what it draws from a Board
 * (positions along the time axis, hour labels, the summary sentence, the row notes, the link to
 * a shift still running). No React, no I/O.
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
import {
  BOARD_STATUSES,
  LOW_ACTIVITY_THRESHOLD,
  type BoardRow,
  type BoardStatus,
} from '@/server/board';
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

const SUMMARY_KEYS: Record<BoardStatus, MessageKey> = {
  working: 'today.summary.working',
  stopped: 'today.summary.stopped',
  late: 'today.summary.late',
  not_started: 'today.summary.notStarted',
  off: 'today.summary.off',
};

/**
 * "5 personnes au travail en ce moment, 1 à l'arrêt, 1 en retard." The non-zero counts in
 * board order; the first carries the noun.
 */
export function buildSummary(locale: Locale, counts: Record<BoardStatus, number>): string {
  const parts: string[] = [];
  for (const status of BOARD_STATUSES) {
    const n = counts[status];
    if (!n) continue;
    const count =
      parts.length === 0
        ? `${n} ${t(locale, n === 1 ? 'today.summary.person' : 'today.summary.people')}`
        : String(n);
    parts.push(t(locale, SUMMARY_KEYS[status], { count }));
  }
  return parts.length ? `${parts.join(', ')}.` : '';
}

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
  return text.replace(/ /g, ' ');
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
    sentences.push(t(locale, STATUS_KEYS[row.status]));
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
