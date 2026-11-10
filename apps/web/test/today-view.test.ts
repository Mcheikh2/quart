import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { formatPercent } from '@quart/shared';
import { BOARD_STATUSES, type BoardRow, type BoardStatus } from '@/server/board';
import {
  axisHours,
  axisPct,
  boardDay,
  dayHref,
  dayNav,
  daySummary,
  earlierShiftLink,
  fillParts,
  filterRows,
  formatSince,
  hourTicks,
  initials,
  isAlone,
  isLowActivity,
  noteText,
  nowPct,
  quarterTicks,
  rowNote,
  rowSummary,
  spanBox,
  statusCounts,
  todoMore,
} from '@/app/(app)/today/view';

// The mockup day: Thursday 5 November 2026 in Tunis (UTC+1), 08:00–20:00 local, now 14:32.
const TZ = 'Africa/Tunis';
const AXIS = { start: '2026-11-05T07:00:00.000Z', end: '2026-11-05T19:00:00.000Z' };
const NOW = '2026-11-05T13:32:00.000Z';
const local = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return new Date(Date.UTC(2026, 10, 5, h - 1, m)).toISOString();
};

const counts = (over: Partial<Record<BoardStatus, number>>): Record<BoardStatus, number> => ({
  working: 0,
  stopped: 0,
  late: 0,
  not_started: 0,
  off: 0,
  ...over,
});

function row(over: Partial<BoardRow>): BoardRow {
  return {
    membershipId: 'm1',
    name: 'Nour Jaziri',
    teams: ['Marketing'],
    status: 'late',
    segments: [],
    screenshotTimes: [],
    workedSeconds: 0,
    trackedSeconds: 0,
    activity: null,
    expectedStart: local('09:00'),
    stoppedAt: null,
    ...over,
  };
}

describe('axis positions', () => {
  it('counts the whole hours of the axis', () => {
    expect(axisHours(AXIS)).toBe(12);
    expect(axisHours({ start: AXIS.start, end: '2026-11-06T00:00:00.000Z' })).toBe(17);
  });

  it('places an instant as a percentage of the axis span', () => {
    expect(axisPct(AXIS, AXIS.start)).toBe(0);
    expect(axisPct(AXIS, AXIS.end)).toBe(100);
    expect(axisPct(AXIS, local('14:00'))).toBe(50);
    expect(axisPct(AXIS, NOW)).toBeCloseTo(54.4444, 3);
  });

  it('clamps instants outside the axis', () => {
    expect(axisPct(AXIS, local('06:30'))).toBe(0);
    expect(axisPct(AXIS, local('21:00'))).toBe(100);
  });

  it('gives a span its left and width, clipped to the axis', () => {
    const box = spanBox(AXIS, local('08:05'), local('12:27'));
    expect(box.left).toBeCloseTo((5 / 720) * 100, 6);
    expect(box.width).toBeCloseTo((262 / 720) * 100, 6);
    expect(spanBox(AXIS, local('07:00'), local('09:00'))).toEqual({ left: 0, width: (60 / 720) * 100 });
  });

  it('places now only when it falls on the axis', () => {
    expect(nowPct(AXIS, NOW)).toBeCloseTo(54.4444, 3);
    expect(nowPct(AXIS, local('21:00'))).toBeNull();
    expect(nowPct(AXIS, null)).toBeNull();
  });
});

describe('hourTicks', () => {
  it('labels every second hour on the viewer clock and hides the ones near now', () => {
    const ticks = hourTicks(AXIS, TZ, NOW);
    expect(ticks.map((t) => t.label)).toEqual(['08:00', '10:00', '12:00', '16:00', '18:00', '20:00']);
    expect(ticks.map((t) => Math.round(t.pct * 1000) / 1000)).toEqual([
      0, 16.667, 33.333, 66.667, 83.333, 100,
    ]);
  });

  it('hides a label within 45 minutes of now, inclusive', () => {
    expect(hourTicks(AXIS, TZ, local('14:45')).map((t) => t.label)).not.toContain('14:00');
    expect(hourTicks(AXIS, TZ, local('14:46')).map((t) => t.label)).toContain('14:00');
    expect(hourTicks(AXIS, TZ, local('15:15')).map((t) => t.label)).not.toContain('16:00');
  });

  it('on a long axis, keeps more room around the now tag', () => {
    // 02:00 to 20:00, 18 hours: an hour is narrow, so 03:00 would sit under the 02:12 tag
    const axis = { start: local('02:00'), end: local('20:00') };
    const labels = hourTicks(axis, TZ, local('02:12')).map((t) => t.label);
    expect(labels).not.toContain('03:00');
    expect(labels).toContain('06:00');
  });

  it('keeps every label when now is off the axis', () => {
    expect(hourTicks(AXIS, TZ, null)).toHaveLength(7);
  });

  it('starts on an even hour when the axis starts on an odd one', () => {
    const axis = { start: local('07:00'), end: local('20:00') };
    expect(hourTicks(axis, TZ, null)[0]).toEqual({ pct: (1 / 13) * 100, label: '08:00' });
  });

  it('spaces labels further apart on a long axis', () => {
    // 06:00 to 24:00, 18 hours: every third hour
    const axis = { start: local('06:00'), end: '2026-11-05T23:00:00.000Z' };
    expect(hourTicks(axis, TZ, null).map((t) => t.label)).toEqual([
      '06:00', '09:00', '12:00', '15:00', '18:00', '21:00', '00:00',
    ]);
  });

  it('reads hours on the viewer clock, not UTC', () => {
    const axis = { start: '2026-11-05T13:00:00.000Z', end: '2026-11-06T01:00:00.000Z' };
    // 08:00–20:00 in Montréal (UTC-5 in November)
    expect(hourTicks(axis, 'America/Toronto', null)[0]!.label).toBe('08:00');
  });
});

describe('quarterTicks', () => {
  const KINDS = ['hour', 'quarter', 'half', 'quarter'] as const;
  /** The local wall-clock time of a tick, read back from its position on the axis. */
  const clockAt = (axis: { start: string; end: string }, pct: number, zone: string) => {
    const start = Date.parse(axis.start);
    const at = start + ((Date.parse(axis.end) - start) * pct) / 100;
    return DateTime.fromMillis(Math.round(at), { zone });
  };

  it('gives 4 ticks per hour on local quarter-hours', () => {
    const axis = { start: local('08:00'), end: local('18:00') };
    const ticks = quarterTicks(axis, TZ);
    expect(ticks).toHaveLength(41);
    ticks.forEach((tick, i) => expect(tick.kind, `tick ${i}`).toBe(KINDS[i % 4]));
    expect(ticks[0]!.pct).toBe(0);
    expect(ticks[1]!.pct).toBeCloseTo(2.5, 10);
    expect(ticks[2]!.pct).toBeCloseTo(5, 10);
    expect(ticks.at(-1)!.pct).toBe(100);
    expect(ticks.map((t) => clockAt(axis, t.pct, TZ).minute % 15)).toEqual(ticks.map(() => 0));
  });

  it('follows a DST change', () => {
    // Europe/Paris on 2026-03-29: 02:00 CET jumps to 03:00 CEST. 00:00–06:00 local is 5 real hours.
    const zone = 'Europe/Paris';
    const axis = { start: '2026-03-28T23:00:00.000Z', end: '2026-03-29T04:00:00.000Z' };
    const ticks = quarterTicks(axis, zone);
    expect(ticks).toHaveLength(21);
    const hours = ticks.filter((t) => t.kind === 'hour').map((t) => clockAt(axis, t.pct, zone).hour);
    expect(hours).toEqual([0, 1, 3, 4, 5, 6]);
    // 01:45 CET is followed by 03:00 CEST, a quarter of an hour later
    const i = ticks.findIndex((t) => t.kind === 'hour' && clockAt(axis, t.pct, zone).hour === 3);
    expect(clockAt(axis, ticks[i - 1]!.pct, zone).toFormat('HH:mm')).toBe('01:45');
    expect(ticks[i]!.pct - ticks[i - 1]!.pct).toBeCloseTo(5, 10);
  });

  it('follows the autumn DST change: the repeated hour gets its own marks', () => {
    // Europe/Paris on 2026-10-25: 03:00 CEST goes back to 02:00 CET. 00:00–03:00 local is 4 real hours.
    const zone = 'Europe/Paris';
    const axis = { start: '2026-10-24T22:00:00.000Z', end: '2026-10-25T02:00:00.000Z' };
    const ticks = quarterTicks(axis, zone);
    expect(ticks).toHaveLength(17);
    ticks.forEach((tick, i) => expect(tick.kind, `tick ${i}`).toBe(KINDS[i % 4]));
    const hours = ticks
      .filter((t) => t.kind === 'hour')
      .map((t) => clockAt(axis, t.pct, zone).toFormat('HH:mm ZZ'));
    expect(hours).toEqual(['00:00 +02:00', '01:00 +02:00', '02:00 +02:00', '02:00 +01:00', '03:00 +01:00']);
    // every mark has its own place
    expect(new Set(ticks.map((t) => t.pct)).size).toBe(17);
  });

  it('starts on the first local quarter-hour of an axis that does not', () => {
    // Kathmandu is UTC+5:45: its quarter-hours still fall on the quarter of the UTC hour
    const zone = 'Asia/Kathmandu';
    const axis = { start: '2026-11-05T02:25:00.000Z', end: '2026-11-05T03:15:00.000Z' }; // 08:10–09:00
    const ticks = quarterTicks(axis, zone);
    expect(ticks.map((t) => clockAt(axis, t.pct, zone).toFormat('HH:mm'))).toEqual([
      '08:15',
      '08:30',
      '08:45',
      '09:00',
    ]);
    expect(ticks.map((t) => t.kind)).toEqual(['quarter', 'half', 'quarter', 'hour']);
  });
});

describe('dayNav', () => {
  const TODAY = '2026-11-10';

  it('today: a previous day, no next one', () => {
    expect(dayNav(TODAY, TODAY, 7)).toEqual({ prev: '2026-11-09', next: null, isToday: true });
  });

  it('seven days back: no previous day', () => {
    expect(dayNav('2026-11-03', TODAY, 7)).toEqual({ prev: null, next: '2026-11-04', isToday: false });
  });

  it('three days back: both ways', () => {
    expect(dayNav('2026-11-07', TODAY, 7)).toEqual({
      prev: '2026-11-06',
      next: '2026-11-08',
      isToday: false,
    });
  });

  it('crosses months and DST changes as plain dates', () => {
    expect(dayNav('2026-03-01', '2026-03-02', 7)).toEqual({
      prev: '2026-02-28',
      next: '2026-03-02',
      isToday: false,
    });
    expect(dayNav('2026-03-29', '2026-03-30', 7).prev).toBe('2026-03-28');
  });
});

describe('dayHref', () => {
  it('links today to the plain page and other days to ?day=', () => {
    expect(dayHref('2026-11-10', '2026-11-10')).toBe('/today');
    expect(dayHref('2026-11-09', '2026-11-10')).toBe('/today?day=2026-11-09');
  });
});

describe('filterRows', () => {
  const rows = [
    row({ membershipId: 'a', name: 'Éloïse Martin', teams: ['Design'] }),
    row({ membershipId: 'b', name: 'Karim Haddad', teams: ['Design', 'Support'] }),
    row({ membershipId: 'c', name: 'Héloïse Ben Ali', teams: ['Support'] }),
    row({ membershipId: 'd', name: 'Nour Jaziri', teams: [] }),
  ];
  const ids = (list: BoardRow[]) => list.map((r) => r.membershipId);

  it('matches "eloise" to "Éloïse Martin" and keeps team order', () => {
    expect(ids(filterRows(rows, { team: null, query: 'eloise' }))).toEqual(['a', 'c']);
    expect(ids(filterRows(rows, { team: null, query: '  ÉLOÏSE ' }))).toEqual(['a', 'c']);
    expect(ids(filterRows(rows, { team: null, query: 'ben a' }))).toEqual(['c']);
    expect(ids(filterRows(rows, { team: null, query: 'zz' }))).toEqual([]);
  });

  it('keeps every row with no filter', () => {
    expect(ids(filterRows(rows, { team: null, query: '' }))).toEqual(['a', 'b', 'c', 'd']);
    expect(ids(filterRows(rows, { team: null, query: '   ' }))).toEqual(['a', 'b', 'c', 'd']);
  });

  it("with a team keeps only that team's rows", () => {
    expect(ids(filterRows(rows, { team: 'Design', query: '' }))).toEqual(['a', 'b']);
    // a second team counts too
    expect(ids(filterRows(rows, { team: 'Support', query: '' }))).toEqual(['b', 'c']);
    expect(ids(filterRows(rows, { team: 'Support', query: 'karim' }))).toEqual(['b']);
    expect(ids(filterRows(rows, { team: 'Ventes', query: '' }))).toEqual([]);
  });
});

describe('statusCounts', () => {
  it('counts every BoardStatus, zeros included', () => {
    const rows = [
      row({ membershipId: 'a', status: 'working' }),
      row({ membershipId: 'b', status: 'working' }),
      row({ membershipId: 'c', status: 'late' }),
    ];
    expect(statusCounts(rows)).toEqual({ working: 2, stopped: 0, late: 1, not_started: 0, off: 0 });
    expect(Object.keys(statusCounts([])).sort()).toEqual([...BOARD_STATUSES].sort());
    expect(statusCounts([])).toEqual(counts({}));
  });
});

describe('daySummary', () => {
  it('weights activity by tracked time; null when nothing tracked', () => {
    const rows = [
      row({ membershipId: 'a', workedSeconds: 3600, trackedSeconds: 3600, activity: 0.8 }),
      row({ membershipId: 'b', workedSeconds: 7200, trackedSeconds: 7200, activity: 0.5 }),
      // nothing tracked yet: no weight
      row({ membershipId: 'c', workedSeconds: 0, activity: null }),
      // a timer just started, no activity block yet: its time counts, its activity can't
      row({ membershipId: 'd', workedSeconds: 600, activity: null }),
    ];
    // (1 h × 80 % + 2 h × 50 %) / 3 h = 60 %, where a plain mean would say 65 %
    expect(daySummary('fr', rows)).toEqual({ hours: '3 h 10', activity: formatPercent('fr', 0.6) });
    expect(daySummary('en', rows)).toEqual({ hours: '3h 10m', activity: '60%' });

    expect(daySummary('fr', [rows[2]!, rows[3]!])).toEqual({ hours: '0 h 10', activity: null });
    expect(daySummary('en', [])).toEqual({ hours: '0h 00m', activity: null });
  });

  it('weights by the time activity was measured over, not the hours: manual time has none', () => {
    const rows = [
      // 8 h added by hand, then half an hour tracked at 20 %
      row({ membershipId: 'a', workedSeconds: 8.5 * 3600, trackedSeconds: 1800, activity: 0.2 }),
      // 4 h tracked at 80 %
      row({ membershipId: 'b', workedSeconds: 4 * 3600, trackedSeconds: 4 * 3600, activity: 0.8 }),
    ];
    // (0.5 h × 20 % + 4 h × 80 %) / 4.5 h = 73 %; weighting by the hours would say 39 %
    expect(daySummary('en', rows)).toEqual({ hours: '12h 30m', activity: '73%' });
  });
});

describe('view.ts in the browser', () => {
  it('loads nothing from the board module at run time (the filters run in the browser)', () => {
    const file = fileURLToPath(new URL('../src/app/(app)/today/view.ts', import.meta.url));
    const code = readFileSync(file, 'utf8');
    const runtime = [...code.matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);
    expect(runtime).not.toContain('@/server/board');
    expect(runtime).toContain('@/server/board-rules');
  });
});

describe('formatSince', () => {
  // inside a sentence, so the number never wraps away from its unit
  const nb = (s: string) => s.replace(/ /g, ' ');
  it('formats the low-activity window', () => {
    expect(formatSince('fr', 120)).toBe(nb('2 h'));
    expect(formatSince('fr', 95)).toBe(nb('1 h 35'));
    expect(formatSince('fr', 65)).toBe(nb('1 h 05'));
    expect(formatSince('fr', 45)).toBe(nb('45 min'));
    expect(formatSince('en', 120)).toBe('2h');
    expect(formatSince('en', 95)).toBe(nb('1h 35m'));
    expect(formatSince('en', 45)).toBe(nb('45 min'));
  });
});

describe('isLowActivity', () => {
  it('agrees with the percentage shown', () => {
    expect(isLowActivity(0.58)).toBe(true);
    expect(isLowActivity(0.594)).toBe(true);
    expect(isLowActivity(0.596)).toBe(false); // shown as 60 %
    expect(isLowActivity(0.74)).toBe(false);
  });
});

describe('initials', () => {
  it('takes the first letters of the first and last names', () => {
    expect(initials('Malek Chebbi')).toBe('MC');
    expect(initials('Marie-Clémentine Ben Abdallah-Lefèvre')).toBe('MA');
    expect(initials('élodie durand')).toBe('ÉD');
    expect(initials('  Hédi  ')).toBe('H');
    expect(initials('')).toBe('');
  });
});

describe('fillParts', () => {
  it('splits a message around its placeholders', () => {
    const b = { bold: 'Nour' };
    expect(fillParts("{name} n'a pas pointé.", { name: b })).toEqual([b, " n'a pas pointé."]);
    expect(fillParts('{name}: {activity} activity', { name: b, activity: '58%' })).toEqual([
      b,
      ': ',
      '58%',
      ' activity',
    ]);
    expect(fillParts('Hi {who}', {})).toEqual(['Hi {who}']);
  });
});

describe('rowNote', () => {
  it('flags a late row in red, except the viewer own row', () => {
    expect(rowNote(row({ status: 'late' }), 'viewer')).toEqual({ kind: 'late', at: local('09:00') });
    expect(rowNote(row({ status: 'late' }), 'm1')).toBeNull();
  });

  it('gives the expected start of a row not started yet', () => {
    expect(rowNote(row({ status: 'not_started' }), 'viewer')).toEqual({
      kind: 'start',
      at: local('09:00'),
    });
    expect(rowNote(row({ status: 'not_started' }), 'm1')).toBeNull();
  });

  it('gives the stop time of a stopped row, own row included', () => {
    const stopped = row({ status: 'stopped', stoppedAt: local('11:54') });
    expect(rowNote(stopped, 'm1')).toEqual({ kind: 'stopped', at: local('11:54') });
  });

  it('has nothing for working and off rows', () => {
    expect(rowNote(row({ status: 'working' }), 'viewer')).toBeNull();
    expect(rowNote(row({ status: 'off', expectedStart: null }), 'viewer')).toBeNull();
  });
});

describe('isAlone', () => {
  it('is true when the only row is the viewer', () => {
    expect(isAlone([row({ membershipId: 'me' })], 'me')).toBe(true);
    expect(isAlone([], 'me')).toBe(true);
    expect(isAlone([row({ membershipId: 'me' }), row({ membershipId: 'x' })], 'me')).toBe(false);
  });
});

describe('rowSummary', () => {
  const opts = { timezone: TZ, viewerMembershipId: 'viewer' };
  const sara = row({
    name: 'Sara Mansour',
    teams: ['Support'],
    status: 'working',
    workedSeconds: 5 * 3600 + 27 * 60,
    activity: 0.74,
  });
  const karim = row({
    name: 'Karim Haddad',
    teams: ['Support'],
    status: 'stopped',
    stoppedAt: local('11:54'),
    workedSeconds: 3 * 3600 + 54 * 60,
    activity: 0.62,
  });
  const nour = row({ name: 'Nour Jaziri', teams: ['Marketing'], status: 'late' });

  it('reads a working row: name, team, status, worked time, activity', () => {
    expect(rowSummary('fr', sara, opts)).toBe(
      'Sara Mansour, Support. Au travail. Temps travaillé : 5 h 27, activité 74 %.',
    );
    expect(rowSummary('en', sara, opts)).toBe(
      'Sara Mansour, Support. Working. Worked 5h 27m, 74% active.',
    );
  });

  it('says when a stopped row stopped', () => {
    expect(rowSummary('fr', karim, opts)).toBe(
      'Karim Haddad, Support. Arrêt à 11:54. Temps travaillé : 3 h 54, activité 62 %.',
    );
    expect(rowSummary('en', karim, opts)).toBe(
      'Karim Haddad, Support. Stopped at 11:54. Worked 3h 54m, 62% active.',
    );
  });

  it('reads the late note, and leaves out a missing activity', () => {
    expect(rowSummary('fr', nour, opts)).toBe(
      'Nour Jaziri, Marketing. En retard. Début prévu à 09:00, aucun pointage. Temps travaillé : 0 h 00.',
    );
    expect(rowSummary('en', nour, opts)).toBe(
      'Nour Jaziri, Marketing. Late. Expected at 09:00, not in yet. Worked 0h 00m.',
    );
  });

  it('gives the status without the note on the viewer own row', () => {
    expect(rowSummary('en', nour, { timezone: TZ, viewerMembershipId: nour.membershipId })).toBe(
      'Nour Jaziri, Marketing. Late. Worked 0h 00m.',
    );
  });

  it('reads rows not started yet and rows off today', () => {
    expect(rowSummary('fr', row({ status: 'not_started' }), opts)).toBe(
      'Nour Jaziri, Marketing. Pas encore en poste. Début prévu à 09:00. Temps travaillé : 0 h 00.',
    );
    const off = row({ name: 'Malek Chebbi', teams: [], status: 'off', expectedStart: null });
    expect(rowSummary('en', off, opts)).toBe('Malek Chebbi, No team. Off today. Worked 0h 00m.');
    expect(rowSummary('fr', off, opts)).toBe(
      "Malek Chebbi, Sans équipe. En repos aujourd'hui. Temps travaillé : 0 h 00.",
    );
  });
});

describe('noteText', () => {
  it('writes a note with its time on the viewer clock', () => {
    expect(noteText('fr', { kind: 'stopped', at: local('11:54') }, TZ)).toBe('Arrêt à 11:54');
    expect(noteText('en', { kind: 'start', at: local('09:00') }, TZ)).toBe('Starts at 09:00');
    expect(noteText('en', { kind: 'late', at: local('09:00') }, TZ)).toBe(
      'Expected at 09:00, not in yet',
    );
  });
});

describe('boardDay', () => {
  const NIGHT = new Date('2026-11-06T01:00:00Z'); // 02:00 on Friday in Tunis

  it('takes today, or a day up to seven days back, on the viewer clock', () => {
    expect(boardDay(undefined, NIGHT, TZ)).toBe('2026-11-06');
    expect(boardDay('2026-11-06', NIGHT, TZ)).toBe('2026-11-06');
    expect(boardDay('2026-11-05', NIGHT, TZ)).toBe('2026-11-05');
    expect(boardDay('2026-10-30', NIGHT, TZ)).toBe('2026-10-30');
    // 01:00 UTC is still Thursday evening in Toronto
    expect(boardDay(undefined, NIGHT, 'America/Toronto')).toBe('2026-11-05');
  });

  it('falls back to today for anything else, without throwing', () => {
    const bad = [
      '',
      'yesterday',
      '2026-11-6',
      '2026-02-30',
      '2026-13-01',
      '2026-11-05T00:00',
      ' 2026-11-05',
      '2026-11-07', // tomorrow
      '2026-10-29', // eight days back
      '0000-01-01',
      '+002026-11-05',
      ['2026-11-05', '2026-11-04'],
    ];
    for (const raw of bad) expect(boardDay(raw, NIGHT, TZ), String(raw)).toBe('2026-11-06');
    // Friday is tomorrow in Toronto
    expect(boardDay('2026-11-06', NIGHT, 'America/Toronto')).toBe('2026-11-05');
  });
});

describe('earlierShiftLink', () => {
  const NIGHT = new Date('2026-11-06T01:00:00Z'); // 02:00 on Friday in Tunis

  it("calls yesterday's running timer last night's shift", () => {
    const link = earlierShiftLink('fr', '2026-11-05', NIGHT, TZ);
    expect(link).toEqual({
      href: '/today?day=2026-11-05',
      text: "Le poste de nuit d'hier est encore en cours — voir",
    });
    expect(earlierShiftLink('en', '2026-11-05', NIGHT, TZ)!.text).toBe(
      "Last night's shift is still running — view",
    );
  });

  it('names an older day by its date, and leaves out days the board cannot show', () => {
    expect(earlierShiftLink('fr', '2026-11-03', NIGHT, TZ)).toEqual({
      href: '/today?day=2026-11-03',
      text: 'Un pointage du mardi 3 novembre est encore en cours — voir',
    });
    expect(earlierShiftLink('en', '2026-11-03', NIGHT, TZ)!.text).toBe(
      'A timer from Tuesday 3 November is still running — view',
    );
    expect(earlierShiftLink('en', '2026-10-20', NIGHT, TZ)).toBeNull();
    expect(earlierShiftLink('en', null, NIGHT, TZ)).toBeNull();
  });
});

describe('todoMore', () => {
  it('counts the items left out, plural-aware', () => {
    expect(todoMore('fr', 5, 6)).toBe('et 1 autre');
    expect(todoMore('fr', 5, 8)).toBe('et 3 autres');
    expect(todoMore('en', 5, 6)).toBe('and 1 more');
    expect(todoMore('en', 5, 9)).toBe('and 4 more');
  });

  it('is null when everything is shown', () => {
    expect(todoMore('fr', 5, 5)).toBeNull();
    expect(todoMore('en', 0, 0)).toBeNull();
  });
});
