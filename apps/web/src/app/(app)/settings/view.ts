import {
  formatDuration,
  t,
  type IsoWeekday,
  type Locale,
  type Schedule,
  type TrackingSettings,
} from '@quart/shared';
import { offsetOf, zoneLabel } from '../../(auth)/signup/timezones';

const NBSP = ' ';
const DAY = 1440;

/** "09:00" (also "9:00") to minutes from midnight, or null when it is not a time of day. */
export function parseClock(text: string): number | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(text);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Length of a shift in minutes; an end at or before the start runs into the next day. */
export function shiftMinutes(startMinute: number, endMinute: number): number {
  return endMinute > startMinute ? endMinute - startMinute : DAY - startMinute + endMinute;
}

export function crossesMidnight(s: Pick<Schedule, 'startMinute' | 'endMinute'>): boolean {
  return s.endMinute <= s.startMinute;
}

/** "lundi" / "lun." / "Monday" / "Mon" for an ISO weekday (1 = Monday). */
export function dayName(locale: Locale, day: number, width: 'long' | 'short'): string {
  const date = new Date(Date.UTC(2024, 0, ((day - 1) % 7) + 1));
  return new Intl.DateTimeFormat(locale === 'fr' ? 'fr-FR' : 'en-GB', {
    timeZone: 'UTC',
    weekday: width,
  }).format(date);
}

/** "du lundi au vendredi" / "Monday to Friday" / "le lundi, le mercredi et le vendredi". */
export function daysPhrase(locale: Locale, weekdays: readonly number[]): string {
  const days = [...new Set(weekdays)].sort((a, b) => a - b);
  if (days.length === 0) return t(locale, 'settings.schedule.noDays');
  if (days.length === 7) return t(locale, 'settings.schedule.every');
  const first = days[0]!;
  const last = days[days.length - 1]!;
  if (days.length >= 3 && last - first === days.length - 1) {
    return t(locale, 'settings.schedule.range', {
      from: dayName(locale, first, 'long'),
      to: dayName(locale, last, 'long'),
    });
  }
  const names = days.map((d) =>
    t(locale, 'settings.schedule.dayOn', { day: dayName(locale, d, 'long') }),
  );
  return new Intl.ListFormat(locale === 'fr' ? 'fr-FR' : 'en-GB', { type: 'conjunction' }).format(names);
}

export interface ScheduleSummary {
  /** The bold part: "9 h 00 par jour". */
  lead: string;
  /** What follows it: "du lundi au vendredi". */
  tail: string;
  night: boolean;
}

export function summarizeSchedule(locale: Locale, s: Schedule): ScheduleSummary {
  const night = crossesMidnight(s);
  const raw = formatDuration(locale, shiftMinutes(s.startMinute, s.endMinute) * 60);
  const duration = locale === 'fr' ? raw.replace(/ /g, NBSP) : raw;
  return {
    lead: t(locale, night ? 'settings.schedule.perNight' : 'settings.schedule.perDay', { duration }),
    tail: daysPhrase(locale, s.weekdays),
    night,
  };
}

export interface StripTick {
  /** Percent from the left edge. */
  at: number;
  label: string;
  /** A weekday name shown in bold before the label (night strip). */
  day?: string;
  /** Label starts at the tick instead of being centred on it. */
  flush?: boolean;
}

export interface Strip {
  ticks: StripTick[];
  segments: Array<{ left: number; width: number }>;
  /** Midnight line, night strip only. */
  midnight?: number;
  /** "compte pour lundi", under the start of the night. */
  under?: { at: number; label: string };
}

/**
 * The bar under the schedule fields. A day shift is drawn on a midnight-to-midnight axis. A night
 * shift is drawn from noon to noon, so the bar stays in one piece across midnight; one that does
 * not fit between two noons (it starts before 12:00) falls back to the midnight axis, in two pieces.
 */
export function buildStrip(locale: Locale, s: Schedule): Strip {
  const length = shiftMinutes(s.startMinute, s.endMinute);
  const pct = (minutes: number) => Math.round((minutes / DAY) * 1e4) / 100;
  const hourTicks = (): StripTick[] =>
    [0, 3, 6, 9, 12, 15, 18, 21, 24].map((h) => ({
      at: (h / 24) * 100,
      label: `${String(h).padStart(2, '0')}:00`,
    }));

  if (!crossesMidnight(s)) {
    return {
      ticks: hourTicks(),
      segments: [{ left: pct(s.startMinute), width: pct(length) }],
    };
  }

  const fromNoon = (s.startMinute - 720 + DAY) % DAY;
  if (fromNoon + length <= DAY) {
    const first = [...s.weekdays].sort((a, b) => a - b)[0] ?? 1;
    const width = locale === 'fr' ? 'long' : 'short';
    return {
      ticks: [
        { at: 0, label: '12:00', day: dayName(locale, first, width), flush: true },
        { at: 25, label: '18:00' },
        { at: 50, label: '00:00', day: dayName(locale, first + 1, width), flush: true },
        { at: 75, label: '06:00' },
        { at: 100, label: '12:00' },
      ],
      segments: [{ left: pct(fromNoon), width: pct(length) }],
      midnight: 50,
      under: {
        at: pct(fromNoon),
        label: t(locale, 'settings.schedule.countsFor', {
          day: dayName(locale, first, 'long'),
        }),
      },
    };
  }

  return {
    ticks: hourTicks(),
    segments: [
      { left: pct(s.startMinute), width: pct(DAY - s.startMinute) },
      { left: 0, width: pct(s.endMinute) },
    ],
  };
}

/** The two notes under a night schedule. Empty for a day shift. */
export function nightRules(locale: Locale, s: Schedule): string[] {
  if (!crossesMidnight(s) || s.weekdays.length === 0) return [];
  const first = [...s.weekdays].sort((a, b) => a - b)[0] as IsoWeekday;
  return [
    t(locale, 'settings.schedule.ruleCounts', {
      from: dayName(locale, first, 'long'),
      to: dayName(locale, first + 1, 'long'),
    }),
    t(locale, 'settings.schedule.ruleLate', { time: formatMinutes(s.startMinute) }),
  ];
}

/** "about 6 months" for a retention period in days. */
export function retentionApprox(locale: Locale, days: number): string {
  if (!Number.isFinite(days) || days < 1) return '';
  if (days < 60) {
    return t(locale, 'settings.tracking.retention.weeks', { count: Math.max(1, Math.round(days / 7)) });
  }
  const months = Math.round(days / 30.44);
  if (months < 24) return t(locale, 'settings.tracking.retention.months', { count: months });
  const years = Math.round(days / 365);
  return t(
    locale,
    years === 1 ? 'settings.tracking.retention.yearOne' : 'settings.tracking.retention.yearMany',
    { count: years },
  );
}

export interface Recording {
  lead: string;
  items: string[];
  never: string;
  neverItems: string[];
  foot: string;
}

/** The right-hand column of Settings: what the current settings mean, in plain words. */
export function describeRecording(
  locale: Locale,
  tracking: TrackingSettings,
  retentionDays: number,
): Recording {
  const n = tracking.screenshotsPer10Min;
  let shots: string;
  if (n === 0) shots = t(locale, 'settings.record.shotsNone');
  else {
    const group = tracking.blurScreenshots ? 'shotsBlurred' : 'shotsSharp';
    // French counts 0 and 1 as singular; here n is at least 1, so only 1 is singular in both.
    shots = t(locale, `settings.record.${group}.${n === 1 ? 'one' : 'many'}`, { count: n });
  }
  return {
    lead: t(locale, 'settings.record.lead'),
    items: [
      shots,
      t(locale, tracking.trackWindowTitles ? 'settings.record.appsWith' : 'settings.record.appsWithout'),
      t(locale, tracking.trackFullUrls ? 'settings.record.sitesWith' : 'settings.record.sitesWithout'),
      t(locale, 'settings.record.input'),
    ],
    never: t(locale, 'settings.record.never'),
    neverItems: [t(locale, 'settings.record.neverItems')],
    foot:
      n === 0
        ? t(locale, 'settings.record.footNone')
        : t(locale, 'settings.record.footDays', { days: retentionDays }),
  };
}

/**
 * The time-zone select: the curated common zones first, then every other zone the runtime knows
 * (`Intl.supportedValuesOf('timeZone')`), A–Z. The company's current zone is always offered,
 * once: on top when the runtime doesn't list it (an alias such as America/Montreal).
 */
export function zoneGroups(
  current: string,
  supported: readonly string[],
  curated: readonly string[],
): { common: string[]; all: string[] } {
  const common = [...curated];
  if (!common.includes(current) && !supported.includes(current)) common.unshift(current);
  const taken = new Set(common);
  const all = [...new Set(supported)].filter((z) => !taken.has(z)).sort();
  return { common, all };
}

export interface ZoneOption {
  value: string;
  label: string;
}

/**
 * The select's labels, made once on the server so the browser's time-zone data can't disagree:
 * "Tunis (UTC+01:00)" for a common zone, "America/Port of Spain (UTC-04:00)" in the full list,
 * region first so that typing "Eu" in the open select jumps to Europe.
 */
export function zoneOptions(
  groups: { common: string[]; all: string[] },
  at: Date,
): { common: ZoneOption[]; all: ZoneOption[] } {
  return {
    common: groups.common.map((z) => ({ value: z, label: zoneLabel(z, at) })),
    all: groups.all.map((z) => ({ value: z, label: `${z.replace(/_/g, ' ')} (${offsetOf(z, at)})` })),
  };
}
