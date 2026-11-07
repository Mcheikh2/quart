import { describe, it, expect } from 'vitest';
import {
  attributeWorkDay,
  shiftWindow,
  resolveSchedule,
  SHIFT_GRACE_MINUTES,
  type Schedule,
} from '../src';

const office: Schedule = { weekdays: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1080 };
const night: Schedule = { weekdays: [1, 2, 3, 4, 5], startMinute: 1320, endMinute: 360 };
const d = (s: string) => new Date(s);

describe('attributeWorkDay', () => {
  it('day shift', () => {
    expect(attributeWorkDay(d('2026-11-05T08:00Z'), office, 'Europe/Paris')).toBe('2026-11-05');
  });
  it('night shift after midnight belongs to start day', () => {
    expect(attributeWorkDay(d('2026-11-06T00:30Z'), night, 'Africa/Tunis')).toBe('2026-11-05');
  });
  it('grace after night shift', () => {
    expect(attributeWorkDay(d('2026-11-06T06:30Z'), night, 'Africa/Tunis')).toBe('2026-11-05');
    expect(attributeWorkDay(d('2026-11-06T08:30Z'), night, 'Africa/Tunis')).toBe('2026-11-06');
  });
  it('no schedule uses local calendar day', () => {
    expect(attributeWorkDay(d('2026-11-05T23:30Z'), null, 'Africa/Tunis')).toBe('2026-11-06');
  });
  it('time zone changes the day', () => {
    const at = d('2026-11-06T03:00Z');
    expect(attributeWorkDay(at, null, 'Europe/Paris')).toBe('2026-11-06');
    expect(attributeWorkDay(at, null, 'America/Montreal')).toBe('2026-11-05');
  });
  it('prefers the containing window when both D-1 and D qualify (within grace)', () => {
    // Back-to-back nightly shifts 22:00-06:00 with 8h grace: at 23:00 Tunis (UTC+1) on Nov 6,
    // the Nov 5 shift ended 17h earlier (no grace), so use a wide-grace schedule instead.
    const long: Schedule = { weekdays: [1, 2, 3, 4, 5, 6, 7], startMinute: 600, endMinute: 540 }; // 10:00 -> 09:00 next day
    // 09:30 Tunis Nov 6: in D-1 grace (ended 09:00) and in D? D shift starts 10:00 -> not inside.
    // 10:30 Tunis Nov 6: inside D shift (starts 10:00), also within 120m grace of D-1? ended 09:00 -> 90m after... no, 10:30 is 90 min after.
    const at = d('2026-11-06T09:30Z'); // 10:30 Tunis
    expect(attributeWorkDay(at, long, 'Africa/Tunis')).toBe('2026-11-06');
    // 09:30 Tunis: only D-1 qualifies
    expect(attributeWorkDay(d('2026-11-06T08:30Z'), long, 'Africa/Tunis')).toBe('2026-11-05');
  });
  it('most recent start wins when both only qualify by grace', () => {
    // Shift 10:00-10:00 next day is not possible; use two grace-only overlaps via large grace.
    // Day shift 09:00-10:00 daily, grace 24h: at 09:30 D+1 inside D+1 window -> D+1.
    const short: Schedule = { weekdays: [1, 2, 3, 4, 5, 6, 7], startMinute: 540, endMinute: 600 };
    expect(attributeWorkDay(d('2026-11-06T08:30Z'), short, 'Africa/Tunis', 1440)).toBe('2026-11-06');
    // 08:00 Tunis Nov 6: not in any window; D shift starts later, D-1 ended 10:00 Nov 5 (22h ago, within 24h grace).
    // D (Nov 6) window starts 09:00, not yet started, so does not qualify; D-1 wins.
    expect(attributeWorkDay(d('2026-11-06T07:00Z'), short, 'Africa/Tunis', 1440)).toBe('2026-11-05');
    // 10:30 Tunis Nov 6: after D window end by 30m (grace) and D-1 within grace too; most recent start = D.
    expect(attributeWorkDay(d('2026-11-06T09:30Z'), short, 'Africa/Tunis', 1440)).toBe('2026-11-06');
  });
  it('exports SHIFT_GRACE_MINUTES = 120', () => {
    expect(SHIFT_GRACE_MINUTES).toBe(120);
  });
});

describe('shiftWindow', () => {
  it('DST night shift', () => {
    const w = shiftWindow('2026-10-24', { weekdays: [6], startMinute: 1320, endMinute: 360 }, 'Europe/Paris');
    expect(w?.start.toISOString()).toBe('2026-10-24T20:00:00.000Z');
    expect(w?.end.toISOString()).toBe('2026-10-25T05:00:00.000Z');
  });
  it('weekend is not a work day', () => {
    expect(shiftWindow('2026-11-07', office, 'Europe/Paris')).toBeNull();
  });
});

describe('resolveSchedule', () => {
  const a = office;
  const b = night;
  const c: Schedule = { weekdays: [1], startMinute: 0, endMinute: 60 };
  it('member over team over company', () => {
    expect(resolveSchedule({ member: a, teams: [b], company: c })).toBe(a);
    expect(resolveSchedule({ teams: [b, c], company: c })).toBe(b);
    expect(resolveSchedule({ member: null, teams: [], company: c })).toBe(c);
  });
  it('empty gives null', () => {
    expect(resolveSchedule({})).toBeNull();
  });
});

describe('invalid input', () => {
  const at = new Date('2026-11-05T08:00Z');
  it('attributeWorkDay throws RangeError for invalid or empty zone', () => {
    expect(() => attributeWorkDay(at, null, 'Not/AZone')).toThrow(RangeError);
    expect(() => attributeWorkDay(at, night, 'Not/AZone')).toThrow(RangeError);
    expect(() => attributeWorkDay(at, night, '')).toThrow(RangeError);
  });
  it('attributeWorkDay throws RangeError for invalid Date', () => {
    expect(() => attributeWorkDay(new Date('nope'), night, 'Europe/Paris')).toThrow(RangeError);
    expect(() => attributeWorkDay(new Date('nope'), null, 'Europe/Paris')).toThrow(RangeError);
  });
  it('shiftWindow throws RangeError for invalid zone', () => {
    expect(() => shiftWindow('2026-11-05', office, 'Not/AZone')).toThrow(RangeError);
    expect(() => shiftWindow('2026-11-05', office, '')).toThrow(RangeError);
  });
});
