import { describe, it, expect } from 'vitest';
import { formatClock, formatDuration, formatLongDate, formatPercent } from '../src/format';

describe('format', () => {
  it('formats durations', () => {
    expect(formatDuration('fr', 327 * 60)).toBe('5 h 27');
    expect(formatDuration('en', 327 * 60)).toBe('5h 27m');
    expect(formatDuration('fr', 0)).toBe('0 h 00');
    expect(formatDuration('en', 89)).toBe('0h 01m');
  });
  it('formats percents', () => {
    expect(formatPercent('fr', 0.74)).toBe('74\u00a0%');
    expect(formatPercent('en', 0.736)).toBe('74%');
  });
  it('formats the clock in the given time zone', () => {
    expect(formatClock('2026-11-05T13:32:00Z', 'Africa/Tunis')).toBe('14:32');
    expect(formatClock(new Date('2026-11-05T23:05:00Z'), 'Europe/Paris')).toBe('00:05');
  });
  it('formats long dates', () => {
    expect(formatLongDate('fr', '2026-11-05')).toBe('Jeudi 5 novembre');
    expect(formatLongDate('en', '2026-11-05')).toBe('Thursday 5 November');
  });
});
