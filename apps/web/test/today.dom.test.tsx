// @vitest-environment jsdom
/**
 * The Today screen's parts in a DOM (jsdom): the name and team filters work on the rows already
 * on the page, the summary follows them and their result is read out; the day controls; the
 * card's sideways scroller; the grid's marks (ruler, bars, manual time, screenshot ticks, now
 * flag, low activity); the legend; the low-activity chart.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { t } from '@quart/shared';
import type { Board, BoardRow, TodoItem } from '@/server/board';

// A plain anchor: the links only need their href here, not the app router.
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { DayControls, FilterControls } from '@/app/(app)/today/TodayControls';
import { StatusSummary, TodayFilterProvider } from '@/app/(app)/today/TodayFilter';
import { Legend } from '@/app/(app)/today/Legend';
import { LowActivityChart } from '@/app/(app)/today/LowActivityChart';
import { TimeSheetGrid } from '@/app/(app)/today/TimeSheetGrid';
import { TodoList } from '@/app/(app)/today/TodoList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

// Thursday 5 November 2026 in Tunis (UTC+1): an 08:00–18:00 axis, now 14:32.
const TZ = 'Africa/Tunis';
const local = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return new Date(Date.UTC(2026, 10, 5, h - 1, m)).toISOString();
};
const NOW = local('14:32');

function row(over: Partial<BoardRow>): BoardRow {
  return {
    membershipId: 'm',
    name: 'Someone',
    teams: [],
    status: 'working',
    segments: [],
    screenshotTimes: [],
    workedSeconds: 0,
    trackedSeconds: 0,
    activity: null,
    expectedStart: local('08:00'),
    stoppedAt: null,
    ...over,
  };
}

const ROWS: BoardRow[] = [
  row({
    membershipId: 'sara',
    name: 'Sara Mansour',
    teams: ['Support'],
    segments: [
      { start: local('08:30'), end: local('12:00'), kind: 'work' },
      { start: local('12:00'), end: local('12:15'), kind: 'idle' },
      { start: local('13:00'), end: NOW, kind: 'work' },
    ],
    screenshotTimes: [local('08:41'), local('08:52'), local('13:07')],
    workedSeconds: 5 * 3600 + 17 * 60,
    trackedSeconds: 5 * 3600 + 17 * 60,
    activity: 0.74,
  }),
  row({
    membershipId: 'camille',
    name: 'Camille Roux',
    teams: ['Ventes'],
    segments: [
      { start: local('09:20'), end: local('12:00'), kind: 'work' },
      { start: local('12:00'), end: local('12:30'), kind: 'manual' },
    ],
    workedSeconds: 3 * 3600 + 10 * 60,
    // the half hour added by hand has no activity
    trackedSeconds: 2 * 3600 + 40 * 60,
    activity: 0.69,
  }),
  row({
    membershipId: 'eloise',
    name: 'Éloïse Martin',
    teams: ['Support'],
    status: 'stopped',
    stoppedAt: local('11:54'),
    segments: [{ start: local('08:00'), end: local('11:54'), kind: 'work' }],
    workedSeconds: 3 * 3600 + 54 * 60,
    trackedSeconds: 3 * 3600 + 54 * 60,
    activity: 0.58,
  }),
  row({ membershipId: 'nour', name: 'Nour Jaziri', teams: ['Marketing'], status: 'late', expectedStart: local('09:00') }),
];

const LOW: Extract<TodoItem, { kind: 'low_activity' }> = {
  kind: 'low_activity',
  membershipId: 'eloise',
  name: 'Éloïse Martin',
  activity: 0.46,
  teamActivity: 0.7,
  sinceMinutes: 120,
};

const BOARD: Board = {
  day: '2026-11-05',
  timezone: TZ,
  axis: { start: local('08:00'), end: local('18:00') },
  rows: ROWS,
  todo: [{ kind: 'late', membershipId: 'nour', name: 'Nour Jaziri', expectedStart: local('09:00') }, LOW],
  todoTotal: 4,
  earlierRunningDay: null,
  counts: { working: 2, stopped: 1, late: 1, not_started: 0, off: 0 },
  teamActivity: 0.67,
};

function mountBoard(locale: 'fr' | 'en' = 'fr') {
  mount(
    <TodayFilterProvider rows={ROWS} locale={locale}>
      <StatusSummary locale={locale} />
      <FilterControls locale={locale} />
      <TimeSheetGrid board={BOARD} locale={locale} viewerMembershipId="owner" now={NOW} />
    </TodayFilterProvider>,
  );
}

const rowEl = (name: string) =>
  [...document.querySelectorAll<HTMLLIElement>('li[data-row]')].find((li) =>
    li.textContent!.includes(name),
  )!;
const shown = () =>
  [...document.querySelectorAll<HTMLLIElement>('li[data-row]')]
    .filter((li) => !li.hidden)
    .map((li) => li.dataset.row);
const summary = () => document.querySelector('[data-summary]')!.textContent!.replace(/\s+/g, ' ').trim();

function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function choose(select: HTMLSelectElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  act(() => {
    set.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}
const nameInput = () => {
  const label = [...document.querySelectorAll('label')].find((l) => l.textContent === 'Filtrer par nom')!;
  return document.getElementById(label.htmlFor) as HTMLInputElement;
};
const teamSelect = () => document.querySelector<HTMLSelectElement>('select[aria-label="Équipe"]')!;

describe('the filters', () => {
  it('start empty: every row shows, and the summary counts them all', () => {
    mountBoard();
    expect(shown()).toEqual(['sara', 'camille', 'eloise', 'nour']);
    expect(summary()).toContain('2 au travail');
    expect(summary()).toContain("1 à l'arrêt");
    expect(summary()).toContain('1 en retard');
    // zero counts are left out
    expect(summary()).not.toContain('pas encore en poste');
    expect(summary()).toContain('12 h 21 suivies, activité moyenne');
  });

  it('filter by name, accents and case aside, and the summary follows', () => {
    mountBoard();
    type(nameInput(), 'eloise');
    expect(shown()).toEqual(['eloise']);
    expect(summary()).toContain("1 à l'arrêt");
    expect(summary()).not.toContain('au travail');
    expect(summary()).toContain('3 h 54 suivies, activité moyenne 58');
    type(nameInput(), '');
    expect(shown()).toEqual(['sara', 'camille', 'eloise', 'nour']);
  });

  it('filter by team: the teams of the rows, A to Z, after "all teams"', () => {
    mountBoard();
    const select = teamSelect();
    expect([...select.options].map((o) => [o.value, o.text])).toEqual([
      ['', 'Toutes les équipes'],
      ['Marketing', 'Marketing'],
      ['Support', 'Support'],
      ['Ventes', 'Ventes'],
    ]);
    choose(select, 'Support');
    expect(shown()).toEqual(['sara', 'eloise']);
    type(nameInput(), 'sara');
    expect(shown()).toEqual(['sara']);
    choose(select, '');
    expect(shown()).toEqual(['sara']);
  });

  it('says so when nobody matches, in a live region', () => {
    mountBoard();
    const status = document.querySelector('[role="status"]')!;
    expect(status.textContent).toBe('');
    type(nameInput(), 'zz');
    expect(shown()).toEqual([]);
    expect(status.textContent).toBe('Personne ne correspond à ce filtre.');
    expect(summary()).toContain('0 h 00 suivies');
  });

  it('announces how many people the filters keep, and nothing while none is set', () => {
    mountBoard();
    const status = document.querySelector('[role="status"]')!;
    type(nameInput(), 'eloise');
    expect(status.textContent).toBe('1 personne sur 4');
    choose(teamSelect(), 'Support');
    expect(status.textContent).toBe('1 personne sur 4');
    type(nameInput(), '');
    expect(status.textContent).toBe('2 personnes sur 4');
    choose(teamSelect(), '');
    expect(status.textContent).toBe('');
    // a blank name filters nothing, so there is nothing to say
    type(nameInput(), '   ');
    expect(status.textContent).toBe('');
  });

  it('keeps the counts and totals out of any live region: the page refreshes every 45 s', () => {
    mountBoard();
    const live = [...document.querySelectorAll('[role="status"], [role="alert"], [aria-live]')];
    expect(live).toHaveLength(1);
    expect(live[0]!.contains(document.querySelector('[data-summary]'))).toBe(false);
  });

  it('speaks English too', () => {
    mountBoard('en');
    expect(summary()).toContain('2 working');
    expect(summary()).toContain('12h 21m tracked,');
    expect(document.querySelector('select[aria-label="Team"]')).not.toBeNull();
    expect([...document.querySelectorAll('label')].some((l) => l.textContent === 'Filter by name')).toBe(true);
    const input = document.getElementById(
      [...document.querySelectorAll('label')].find((l) => l.textContent === 'Filter by name')!.htmlFor,
    ) as HTMLInputElement;
    type(input, 'eloise');
    expect(document.querySelector('[role="status"]')!.textContent).toBe('1 of 4 people');
  });
});

describe("the time card's sideways scroller", () => {
  it('is a named region the keyboard can reach, so it can be scrolled on a narrow screen', () => {
    mountBoard();
    const region = document.querySelector<HTMLElement>('[role="region"]')!;
    expect(region.getAttribute('aria-label')).toBe("Journées de l'équipe");
    expect(region.tabIndex).toBe(0);
    expect(region.querySelector('[data-ruler]')).not.toBeNull();
    expect(region.querySelectorAll('li[data-row]')).toHaveLength(4);
  });

  it("is named after the viewer's own day on an employee's board", () => {
    mount(
      <TodayFilterProvider rows={[ROWS[0]!]} locale="en">
        <TimeSheetGrid board={{ ...BOARD, rows: [ROWS[0]!] }} locale="en" viewerMembershipId="sara" now={NOW} self />
      </TodayFilterProvider>,
    );
    expect(document.querySelector('[role="region"]')!.getAttribute('aria-label')).toBe('Your day');
  });

  it('has a neutral name in both languages: what it holds, not how it scrolls', () => {
    expect(t('fr', 'today.scroll.team')).toBe("Journées de l'équipe");
    expect(t('fr', 'today.scroll.self')).toBe('Votre journée');
    expect(t('en', 'today.scroll.team')).toBe("The team's days");
    expect(t('en', 'today.scroll.self')).toBe('Your day');
  });

  it('keeps its focus ring inside its own box: the card around it clips what overflows', () => {
    // jsdom's import.meta.url is not a file URL: resolve from this file's folder
    const css = readFileSync(join(__dirname, '../src/app/(app)/today/today.module.css'), 'utf8');
    const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selector: m[1]!.trim(),
      body: m[2]!,
    }));
    const focus = rules.find((r) => r.selector === '.scroll:focus-visible');
    expect(focus, 'a .scroll:focus-visible rule').toBeTruthy();
    expect(Number(/outline-offset:\s*(-?[\d.]+)px/.exec(focus!.body)?.[1])).toBeLessThan(0);
    // otherwise the global ring (2 px cobalt): never removed
    expect(focus!.body).not.toMatch(/outline:\s*none/);
    // and the card does clip: that is why the ring goes inside
    expect(rules.find((r) => r.selector === '.day')!.body).toMatch(/overflow:\s*hidden/);
    // A scroller's own outline is painted under its content (the late row's wash, the frost wash
    // after now), so the same ring is drawn again above it, on the frame around the scroller.
    const over = rules.find((r) => r.selector === '.frame:has(> .scroll:focus-visible)::after');
    expect(over, 'a ring over the contents').toBeTruthy();
    expect(over!.body).toMatch(/box-shadow:\s*inset 0 0 0 2px var\(--cobalt\)/);
    expect(over!.body).toMatch(/pointer-events:\s*none/);
    // above the now-line (z-index 3), the highest thing in the card
    expect(Number(/z-index:\s*(\d+)/.exec(over!.body)?.[1])).toBeGreaterThan(3);
  });

  it('sits in a frame, which draws that ring', () => {
    mountBoard();
    const region = document.querySelector<HTMLElement>('[role="region"]')!;
    expect(region.parentElement!.dataset.frame).toBe('true');
  });
});

describe('DayControls', () => {
  const links = () =>
    [...document.querySelectorAll('a')].map((a) => [a.getAttribute('aria-label') ?? a.textContent, a.getAttribute('href')]);

  it('on today: back a day and to today; no next day', () => {
    mount(<DayControls locale="fr" prevHref="/today?day=2026-11-04" nextHref={null} todayHref="/today" />);
    expect(links()).toEqual([
      ['Jour précédent', '/today?day=2026-11-04'],
      ["Aujourd'hui", '/today'],
    ]);
    const next = document.querySelector<HTMLButtonElement>('button[aria-label="Jour suivant"]')!;
    expect(next.disabled).toBe(true);
  });

  it('seven days back: no previous day', () => {
    mount(<DayControls locale="en" prevHref={null} nextHref="/today?day=2026-10-30" todayHref="/today" />);
    expect(document.querySelector<HTMLButtonElement>('button[aria-label="Previous day"]')!.disabled).toBe(true);
    expect(links()).toEqual([
      ['Today', '/today'],
      ['Next day', '/today?day=2026-10-30'],
    ]);
  });

  it('Day is on; Week and Month are disabled and say "Soon"', () => {
    mount(<DayControls locale="fr" prevHref={null} nextHref={null} todayHref="/today" />);
    const group = document.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute('aria-label')).toBe('Période');
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    expect(radios.map((r) => [r.value, r.checked, r.disabled])).toEqual([
      ['day', true, false],
      ['week', false, true],
      ['month', false, true],
    ]);
    for (const r of radios.slice(1)) {
      expect(document.getElementById(r.getAttribute('aria-describedby')!)!.textContent).toBe('Bientôt');
    }
  });
});

describe('TimeSheetGrid', () => {
  it('draws the ruler with four marks per hour and the now flag', () => {
    mountBoard();
    const ruler = document.querySelector('[data-ruler]')!;
    const marks = [...ruler.querySelectorAll<HTMLElement>('[data-tick]')];
    expect(marks).toHaveLength(41);
    expect(marks.slice(0, 5).map((m) => m.dataset.tick)).toEqual(['hour', 'quarter', 'half', 'quarter', 'hour']);
    expect(ruler.querySelector('[data-flag]')!.textContent).toBe('14:32');
    // hour labels: every second hour, none under the flag
    expect([...ruler.querySelectorAll('[data-label]')].map((l) => l.textContent)).toEqual([
      '08:00',
      '10:00',
      '12:00',
      '16:00',
      '18:00',
    ]);
  });

  it('draws work, idle and manual bars and the screenshot ticks', () => {
    mountBoard();
    const kinds = (name: string) => [...rowEl(name).querySelectorAll<HTMLElement>('[data-seg]')].map((s) => s.dataset.seg);
    expect(kinds('Sara')).toEqual(['work', 'idle', 'work']);
    expect(kinds('Camille')).toEqual(['work', 'manual']);
    expect(rowEl('Sara').querySelectorAll('[data-shot]')).toHaveLength(3);
  });

  it('shows hours and activity, vermillon when low, a dash when none', () => {
    mountBoard();
    const act = (name: string) => rowEl(name).querySelector<HTMLElement>('[data-activity]')!;
    expect(rowEl('Sara').querySelector('[data-hours]')!.textContent).toBe('5 h 17');
    expect(act('Sara').textContent).toContain('74');
    expect(act('Sara').dataset.low).toBeUndefined();
    expect(act('Éloïse').dataset.low).toBe('true');
    expect(act('Nour').textContent).toBe('–');
    // the meter is as long as the activity
    expect(act('Sara').querySelector<HTMLElement>('[data-meter] i')!.style.width).toBe('74%');
  });

  it('keeps one sentence per row for screen readers, and the drawing hidden', () => {
    mountBoard();
    const sara = rowEl('Sara');
    expect(sara.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(sara.textContent).toContain('Sara Mansour, Support. Au travail.');
  });

  it('marks the late row and its expected start', () => {
    mountBoard();
    expect(rowEl('Nour').dataset.attn).toBe('true');
    expect(rowEl('Nour').textContent).toContain('Début prévu à 09:00, aucun pointage');
    expect(rowEl('Sara').dataset.attn).toBeUndefined();
  });
});

describe('Legend', () => {
  it('names work, idle, manual time, screenshots and now', () => {
    mount(<Legend locale="fr" />);
    const items = [...document.querySelectorAll('li')];
    expect(items.map((li) => li.textContent)).toEqual([
      'Travail',
      'Inactif',
      'Temps manuel',
      "Capture d'écran",
      'Maintenant',
    ]);
    expect(items.map((li) => li.querySelector<HTMLElement>('[data-key]')!.dataset.key)).toEqual([
      'work',
      'idle',
      'manual',
      'shot',
      'now',
    ]);
  });
});

describe('the To do panel', () => {
  it('lists the items, the "and N more" line and the low-activity chart', () => {
    mount(<TodoList items={BOARD.todo} total={BOARD.todoTotal} locale="fr" timezone={TZ} />);
    const panel = document.querySelector('aside')!;
    // the count is read with the title, apart from it
    expect(panel.querySelector('h2')!.textContent).toBe('À traiter 4');
    expect(panel.querySelectorAll('li')).toHaveLength(2);
    expect(panel.textContent).toContain('et 2 autres');
    // no reminder, approval or "see all" here
    expect(panel.querySelectorAll('button')).toHaveLength(0);
    expect(panel.querySelector('[data-chart]')).not.toBeNull();
  });

  it('the chart: the person over the window against the team, as two bars', () => {
    mount(<LowActivityChart locale="fr" name="Éloïse Martin" activity={0.46} teamActivity={0.7} />);
    const bars = [...document.querySelectorAll<HTMLElement>('[data-bar]')];
    expect(bars.map((b) => [b.dataset.bar, b.style.width])).toEqual([
      ['person', '46%'],
      ['team', '70%'],
    ]);
    const text = document.body.textContent!;
    expect(text).toContain('Éloïse');
    expect(text).toContain('Équipe');
  });
});
