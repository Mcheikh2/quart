import { describe, expect, it } from 'vitest';
import type { TrackingSettings } from '@quart/shared';
import { plural } from '@/app/(app)/plural';
import {
  buildStrip,
  daysPhrase,
  describeRecording,
  nightRules,
  parseClock,
  retentionApprox,
  summarizeSchedule,
  zoneGroups,
  zoneOptions,
} from '@/app/(app)/settings/view';

const defaults: TrackingSettings = {
  screenshotsPer10Min: 1,
  blurScreenshots: false,
  idleMinutes: 5,
  trackWindowTitles: false,
  trackFullUrls: false,
};
const office = { weekdays: [1, 2, 3, 4, 5] as const, startMinute: 540, endMinute: 1080 };
const night = { weekdays: [1, 2, 3, 4, 5] as const, startMinute: 1320, endMinute: 360 };

describe('what Quart records', () => {
  it('describes the defaults in French, as in the approved mockup', () => {
    const r = describeRecording('fr', defaults, 183);
    expect(r.lead).toBe('Avec ces réglages, seulement quand le minuteur tourne :');
    expect(r.items).toEqual([
      '1 capture nette par tranche de 10 min',
      'les applications utilisées, sans le titre des fenêtres',
      "les sites visités, sans l'adresse complète",
      'le nombre de secondes avec clavier ou souris',
    ]);
    expect(r.never).toBe('Jamais :');
    expect(r.neverItems).toEqual(['les touches tapées, le presse-papiers, le micro ni la caméra']);
    expect(r.foot).toContain('supprimées après 183 jours');
  });

  it('describes the defaults in English', () => {
    const r = describeRecording('en', defaults, 183);
    expect(r.items[0]).toBe('1 unblurred screenshot per 10 minutes');
    expect(r.items[1]).toBe('the apps used, without window titles');
    expect(r.items[2]).toBe('the websites visited, without full addresses');
    expect(r.foot).toBe(
      'Screenshots are deleted after 183 days. Everyone sees what is recorded about them in My data.',
    );
  });

  it('follows the settings: blur, count, titles, urls, none', () => {
    const on = { ...defaults, screenshotsPer10Min: 3 as const, blurScreenshots: true, trackWindowTitles: true, trackFullUrls: true };
    const fr = describeRecording('fr', on, 30);
    expect(fr.items[0]).toBe('3 captures floutées par tranche de 10 min');
    expect(fr.items[1]).toContain('avec le titre');
    expect(fr.items[2]).toContain("avec l'adresse");
    expect(describeRecording('en', on, 30).items[0]).toBe('3 blurred screenshots per 10 minutes');
    const none = describeRecording('en', { ...defaults, screenshotsPer10Min: 0 }, 183);
    expect(none.items[0]).toBe('no screenshots');
    expect(none.foot).not.toMatch(/deleted after/);
  });
});

describe('schedule helpers', () => {
  it('parses 24-hour times only', () => {
    expect(parseClock('09:00')).toBe(540);
    expect(parseClock('9:05')).toBe(545);
    expect(parseClock('22:00')).toBe(1320);
    expect(parseClock('24:00')).toBeNull();
    expect(parseClock('9h')).toBeNull();
    expect(parseClock('12:60')).toBeNull();
  });

  it('summarises a day shift and a night shift', () => {
    expect(summarizeSchedule('fr', { ...office, weekdays: [1, 2, 3, 4, 5] })).toEqual({
      lead: '9 h 00 par jour',
      tail: 'du lundi au vendredi',
      night: false,
    });
    expect(summarizeSchedule('en', { ...night, weekdays: [1, 2, 3, 4, 5] })).toEqual({
      lead: '8h 00m a night',
      tail: 'Monday to Friday',
      night: true,
    });
  });

  it('phrases day sets', () => {
    expect(daysPhrase('en', [1, 3, 5])).toBe('Monday, Wednesday and Friday');
    expect(daysPhrase('fr', [1, 3, 5])).toBe('le lundi, le mercredi et le vendredi');
    expect(daysPhrase('fr', [1, 2, 3, 4, 5, 6, 7])).toBe('tous les jours');
    expect(daysPhrase('en', [6, 7])).toBe('Saturday and Sunday');
  });

  it('draws a day shift on a midnight axis', () => {
    const strip = buildStrip('en', { ...office, weekdays: [1] });
    expect(strip.ticks).toHaveLength(9);
    expect(strip.segments).toEqual([{ left: 37.5, width: 37.5 }]);
    expect(strip.midnight).toBeUndefined();
  });

  it('draws a 22:00 to 06:00 shift from noon to noon, in one piece', () => {
    const strip = buildStrip('fr', { ...night, weekdays: [1, 2, 3, 4, 5] });
    expect(strip.segments).toEqual([{ left: 41.67, width: 33.33 }]);
    expect(strip.midnight).toBe(50);
    expect(strip.ticks.map((x) => x.label)).toEqual(['12:00', '18:00', '00:00', '06:00', '12:00']);
    expect(strip.ticks[0]!.day).toBe('lundi');
    expect(strip.ticks[2]!.day).toBe('mardi');
    expect(strip.under).toEqual({ at: 41.67, label: 'compte pour lundi' });
  });

  it('splits a crossing shift that starts before noon at midnight', () => {
    const strip = buildStrip('en', { weekdays: [1], startMinute: 480, endMinute: 120 });
    expect(strip.segments).toHaveLength(2);
    expect(strip.segments[0]).toEqual({ left: 33.33, width: 66.67 });
    expect(strip.segments[1]).toEqual({ left: 0, width: 8.33 });
  });

  it('explains how a night is counted, only for nights', () => {
    expect(nightRules('en', { ...night, weekdays: [1, 2, 3, 4, 5] })).toEqual([
      'A night counts for the day it starts: Monday night into Tuesday counts as Monday, in timesheets and reports.',
      'Anyone not in by 22:00 shows up in To do on Today.',
    ]);
    expect(nightRules('fr', { ...office, weekdays: [1] })).toEqual([]);
  });

  it('approximates a retention period', () => {
    expect(retentionApprox('fr', 183)).toBe('environ 6 mois');
    expect(retentionApprox('en', 183)).toBe('about 6 months');
    expect(retentionApprox('en', 14)).toBe('about 2 weeks');
    expect(retentionApprox('en', 730)).toBe('about 2 years');
  });
});

describe('plural', () => {
  it('counts 0 and 1 as singular in French, only 1 in English', () => {
    expect(plural('fr', 0, 'team.lede.activeOne', 'team.lede.activeMany')).toBe('0 personne active');
    expect(plural('fr', 2, 'team.lede.activeOne', 'team.lede.activeMany')).toBe('2 personnes actives');
    expect(plural('en', 0, 'team.lede.activeOne', 'team.lede.activeMany')).toBe('0 active people');
    expect(plural('en', 1, 'team.lede.activeOne', 'team.lede.activeMany')).toBe('1 active person');
  });
});

describe('zoneGroups (the Settings time-zone select)', () => {
  const curated = ['Africa/Tunis', 'Europe/Paris', 'UTC'];
  const supported = ['Europe/Paris', 'Africa/Abidjan', 'Asia/Tokyo', 'Africa/Tunis', 'America/Toronto'];

  it('puts the common zones first, then every other supported zone A–Z', () => {
    expect(zoneGroups('Africa/Tunis', supported, curated)).toEqual({
      common: ['Africa/Tunis', 'Europe/Paris', 'UTC'],
      all: ['Africa/Abidjan', 'America/Toronto', 'Asia/Tokyo'],
    });
  });

  it("always offers the company's current zone, once", () => {
    expect(zoneGroups('Asia/Tokyo', supported, curated).common).toEqual(curated);
    expect(zoneGroups('Asia/Tokyo', supported, curated).all).toContain('Asia/Tokyo');
    // a valid zone the runtime doesn't list (an alias) goes on top
    const odd = zoneGroups('America/Montreal', supported, curated);
    expect(odd.common[0]).toBe('America/Montreal');
    expect(odd.all).not.toContain('America/Montreal');
  });

  it('lists every IANA zone of the runtime', () => {
    const all = Intl.supportedValuesOf('timeZone');
    const groups = zoneGroups('Africa/Tunis', all, curated);
    expect(new Set([...groups.common, ...groups.all]).size).toBe(groups.common.length + groups.all.length);
    for (const zone of all) expect([...groups.common, ...groups.all]).toContain(zone);
  });
});

describe('zoneOptions', () => {
  it('labels common zones by city and the full list by region, with the offset at that instant', () => {
    const at = new Date('2026-11-05T12:00:00Z');
    expect(zoneOptions({ common: ['Africa/Tunis', 'UTC'], all: ['America/Port_of_Spain'] }, at)).toEqual({
      common: [
        { value: 'Africa/Tunis', label: 'Tunis (UTC+01:00)' },
        { value: 'UTC', label: 'UTC' },
      ],
      all: [{ value: 'America/Port_of_Spain', label: 'America/Port of Spain (UTC-04:00)' }],
    });
  });
});
