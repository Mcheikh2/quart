import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BOARD_STATUSES, type BoardStatus } from '@/server/board';
import {
  Button,
  COMPANY_PILL,
  CompanyStatusPill,
  Dialog,
  Field,
  Icon,
  type IconName,
  PERSON_PILL,
  Segmented,
  Select,
  Sheet,
  StatusPill,
  Table,
  Tabs,
  Toast,
} from '@/components';
import type { CompanyDisplayStatus } from '@/components/CompanyStatusPill';
import { wrapFocus } from '@/components/focus';

const html = (node: ReactElement) => renderToStaticMarkup(node);

/** Every opening tag named `tag` in `markup`. */
const tags = (markup: string, tag: string) => markup.match(new RegExp(`<${tag}\\b[^>]*>`, 'g')) ?? [];

/** The value of `name` in one opening tag. */
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/** The text inside the element whose id is `id`. */
const textOf = (markup: string, id: string) => {
  const m = new RegExp(`<(\\w+)[^>]*\\sid="${id}"[^>]*>(.*?)</\\1>`).exec(markup);
  return m?.[2]?.replace(/<[^>]+>/g, '');
};

const noop = () => {};

describe('StatusPill', () => {
  const expected: Record<BoardStatus, { icon: IconName; tone: string }> = {
    working: { icon: 'dot', tone: 'work' },
    not_started: { icon: 'half', tone: 'idle' },
    late: { icon: 'triangle', tone: 'late' },
    off: { icon: 'slash-circle', tone: 'off' },
    stopped: { icon: 'square', tone: 'stop' },
  };

  it('renders an icon and the label for every BoardStatus', () => {
    expect(Object.keys(PERSON_PILL).sort()).toEqual([...BOARD_STATUSES].sort());
    for (const status of BOARD_STATUSES) {
      expect(PERSON_PILL[status], status).toEqual(expected[status]);
      const out = html(<StatusPill status={status} label={`Label for ${status}`} />);
      expect(out).toContain(`Label for ${status}`);
      const [svg] = tags(out, 'svg');
      expect(svg && attr(svg, 'data-icon'), status).toBe(PERSON_PILL[status].icon);
      // the label carries the meaning; the shape repeats it for sighted people
      expect(svg && attr(svg, 'aria-hidden'), status).toBe('true');
      expect(attr(tags(out, 'span')[0]!, 'data-tone'), status).toBe(PERSON_PILL[status].tone);
    }
  });
});

describe('CompanyStatusPill', () => {
  it('renders the hourglass, check, lock and no-entry icons with their labels', () => {
    const cases: Array<[CompanyDisplayStatus, IconName, string, string]> = [
      ['trial', 'hourglass', 'trial', 'Essai'],
      ['active', 'check', 'active', 'Active'],
      ['read_only', 'lock', 'ro', 'Lecture seule'],
      ['suspended', 'no-entry', 'susp', 'Suspendue'],
    ];
    expect(Object.keys(COMPANY_PILL).sort()).toEqual(cases.map(([s]) => s).sort());
    for (const [status, icon, tone, label] of cases) {
      expect(COMPANY_PILL[status]).toEqual({ icon, tone });
      const out = html(<CompanyStatusPill status={status} label={label} />);
      expect(out).toContain(label);
      expect(attr(tags(out, 'svg')[0]!, 'data-icon'), status).toBe(icon);
      expect(attr(tags(out, 'span')[0]!, 'data-tone'), status).toBe(tone);
    }
  });
});

describe('Button', () => {
  it('defaults to type=button and secondary', () => {
    const [button] = tags(html(<Button>Refuser</Button>), 'button');
    expect(attr(button!, 'type')).toBe('button');
    expect(attr(button!, 'data-variant')).toBe('secondary');
    expect(attr(button!, 'data-size')).toBe('md');
  });

  it('passes the variant, size, type and native attributes, with an optional icon', () => {
    const out = html(
      <Button variant="danger" size="sm" type="submit" icon="no-entry" name="op" value="suspend" disabled>
        Suspendre
      </Button>,
    );
    const [button] = tags(out, 'button');
    expect(attr(button!, 'type')).toBe('submit');
    expect(attr(button!, 'data-variant')).toBe('danger');
    expect(attr(button!, 'data-size')).toBe('sm');
    expect(attr(button!, 'name')).toBe('op');
    expect(button).toContain(' disabled=""');
    expect(attr(tags(out, 'svg')[0]!, 'data-icon')).toBe('no-entry');
    expect(out).toContain('Suspendre');
  });
});

describe('Field', () => {
  it('ties label, hint and error to the input', () => {
    const out = html(<Field label="E-mail" hint="Celui du travail." error="Saisissez un e-mail." name="email" />);
    const [input] = tags(out, 'input');
    const id = attr(input!, 'id')!;
    expect(id).toBeTruthy();
    expect(attr(tags(out, 'label')[0]!, 'for')).toBe(id);
    expect(attr(input!, 'name')).toBe('email');
    expect(attr(input!, 'aria-invalid')).toBe('true');
    const described = attr(input!, 'aria-describedby')!.split(' ');
    expect(described).toHaveLength(2);
    expect(described.map((d) => textOf(out, d))).toEqual(['Celui du travail.', 'Saisissez un e-mail.']);
  });

  it('is valid, and described by its hint only, without an error', () => {
    const [input] = tags(html(<Field label="Nom" hint="Tel qu'il apparaît." />), 'input');
    expect(attr(input!, 'aria-invalid')).toBeUndefined();
    expect(attr(input!, 'aria-describedby')!.split(' ')).toHaveLength(1);
    const [bare] = tags(html(<Field label="Nom" />), 'input');
    expect(attr(bare!, 'aria-describedby')).toBeUndefined();
  });

  it('can hide its label from view and keep it for assistive tech (a search box)', () => {
    const out = html(<Field label="Rechercher une entreprise" labelHidden icon="search" />);
    const [label] = tags(out, 'label');
    expect(attr(label!, 'class')).toMatch(/visuallyHidden/);
    expect(attr(label!, 'for')).toBe(attr(tags(out, 'input')[0]!, 'id'));
    expect(out).toContain('Rechercher une entreprise');
    expect(attr(tags(html(<Field label="Nom" />), 'label')[0]!, 'class')).not.toMatch(/visuallyHidden/);
  });

  it('keeps a given id and shows the icon', () => {
    const out = html(<Field label="Rechercher" id="q" icon="search" type="search" />);
    expect(attr(tags(out, 'input')[0]!, 'id')).toBe('q');
    expect(attr(tags(out, 'label')[0]!, 'for')).toBe('q');
    expect(attr(tags(out, 'svg')[0]!, 'data-icon')).toBe('search');
  });
});

describe('Select', () => {
  it('lists the options under its label', () => {
    const out = html(
      <Select
        label="Équipe"
        name="team"
        defaultValue="b"
        options={[
          { value: 'a', label: 'Toutes les équipes' },
          { value: 'b', label: 'Design' },
        ]}
      />,
    );
    const [select] = tags(out, 'select');
    expect(attr(tags(out, 'label')[0]!, 'for')).toBe(attr(select!, 'id'));
    expect(tags(out, 'option').map((o) => attr(o, 'value'))).toEqual(['a', 'b']);
    expect(tags(out, 'option')[1]).toContain('selected');
  });
});

describe('Tabs', () => {
  it('marks only the current item with aria-current=page', () => {
    const out = html(
      <Tabs
        label="Navigation principale"
        items={[
          { href: '/today', label: "Aujourd'hui", current: false },
          { href: '/team', label: 'Équipe', current: true, count: 12 },
          { href: '/projects', label: 'Projets', current: false },
        ]}
      />,
    );
    const [nav] = tags(out, 'nav');
    expect(attr(nav!, 'aria-label')).toBe('Navigation principale');
    const links = tags(out, 'a');
    expect(links.map((a) => attr(a, 'href'))).toEqual(['/today', '/team', '/projects']);
    expect(links.map((a) => attr(a, 'aria-current'))).toEqual([undefined, 'page', undefined]);
    expect(out).toContain('>12<');
  });
});

describe('Segmented', () => {
  it('disabled items are disabled radios with their hint text', () => {
    const out = html(
      <Segmented
        label="Période"
        name="range"
        value="day"
        items={[
          { value: 'day', label: 'Jour' },
          { value: 'week', label: 'Semaine', disabled: true, hint: 'Bientôt' },
          { value: 'month', label: 'Mois', disabled: true, hint: 'Bientôt' },
        ]}
      />,
    );
    expect(out).toMatch(/role="radiogroup"/);
    expect(out).toContain('aria-label="Période"');
    const radios = tags(out, 'input');
    expect(radios.map((r) => attr(r, 'type'))).toEqual(['radio', 'radio', 'radio']);
    expect(radios.map((r) => attr(r, 'name'))).toEqual(['range', 'range', 'range']);
    expect(radios.map((r) => r.includes(' checked=""'))).toEqual([true, false, false]);
    expect(radios.map((r) => r.includes(' disabled=""'))).toEqual([false, true, true]);
    for (const r of radios.slice(1)) expect(textOf(out, attr(r, 'aria-describedby')!)).toBe('Bientôt');
    expect(attr(radios[0]!, 'aria-describedby')).toBeUndefined();
  });
});

describe('Toast', () => {
  it('is a status message with its action and a way to close it', () => {
    const out = html(
      <Toast message="Temps manuel approuvé." action={{ label: 'Annuler', onClick: noop }} onClose={noop} />,
    );
    expect(out).toMatch(/^<div[^>]*role="status"/);
    expect(out).toContain('Temps manuel approuvé.');
    const buttons = tags(out, 'button');
    expect(buttons).toHaveLength(2);
    expect(out).toMatch(/<button[^>]*>Annuler<\/button>/);
    expect(attr(buttons[1]!, 'aria-label')).toBeTruthy();
  });
});

describe('Dialog', () => {
  it('is a native dialog named by its title, shown by showModal() rather than the open attribute', () => {
    const out = html(
      <Dialog open title="Suspendre Carthage Studio ?" onClose={noop}>
        <p>Le suivi s’arrête.</p>
      </Dialog>,
    );
    const [dialog] = tags(out, 'dialog');
    expect(dialog).toBeTruthy();
    expect(dialog).not.toMatch(/\sopen=/);
    expect(textOf(out, attr(dialog!, 'aria-labelledby')!)).toBe('Suspendre Carthage Studio ?');
    expect(out).toContain('Le suivi s’arrête.');
  });
});

describe('wrapFocus (the dialog keeps Tab inside)', () => {
  const [a, b, c] = ['a', 'b', 'c'];
  const items = [a, b, c];

  it('sends Tab from the last control to the first, and Shift+Tab from the first to the last', () => {
    expect(wrapFocus(items, c, false)).toBe(a);
    expect(wrapFocus(items, a, true)).toBe(c);
  });

  it('leaves Tab alone between controls', () => {
    expect(wrapFocus(items, a, false)).toBeNull();
    expect(wrapFocus(items, b, true)).toBeNull();
  });

  it('brings focus that is elsewhere (the dialog itself) back to the ends, and does nothing without controls', () => {
    expect(wrapFocus(items, 'dialog', false)).toBe(a);
    expect(wrapFocus(items, 'dialog', true)).toBe(c);
    expect(wrapFocus([], 'dialog', false)).toBeNull();
  });
});

describe('Sheet and Table', () => {
  it('renders a sheet as a section or a div', () => {
    expect(html(<Sheet>x</Sheet>)).toMatch(/^<section/);
    expect(html(<Sheet as="div" padded>x</Sheet>)).toMatch(/^<div[^>]*data-padded="true"/);
  });

  it('renders a captioned table whose selected row is marked', () => {
    const out = html(
      <Table
        label="Entreprises"
        head={
          <Table.Row>
            <Table.Cell header="col">Entreprise</Table.Cell>
            <Table.Cell header="col" align="end">
              Sièges
            </Table.Cell>
          </Table.Row>
        }
      >
        <Table.Row>
          <Table.Cell header="row">Medina Digital</Table.Cell>
          <Table.Cell align="end">24 / 25</Table.Cell>
        </Table.Row>
        <Table.Row selected>
          <Table.Cell header="row">Carthage Studio</Table.Cell>
          <Table.Cell align="end">7 / 10</Table.Cell>
        </Table.Row>
      </Table>,
    );
    expect(out).toMatch(/<caption[^>]*>Entreprises<\/caption>/);
    expect(tags(out, 'th').map((th) => attr(th, 'scope'))).toEqual(['col', 'col', 'row', 'row']);
    expect(tags(out, 'tr').map((tr) => attr(tr, 'data-selected'))).toEqual([undefined, undefined, 'true']);
    expect(tags(out, 'td').map((td) => attr(td, 'data-align'))).toEqual(['end', 'end']);
  });
});

describe('Icon', () => {
  const names: IconName[] = [
    'dot',
    'half',
    'triangle',
    'slash-circle',
    'square',
    'hourglass',
    'check',
    'lock',
    'no-entry',
    'chevron-down',
    'chevron-up',
    'chevron-left',
    'chevron-right',
    'search',
    'x',
    'download',
    'undo',
  ];

  it('draws every icon of the set, decorative unless labelled', () => {
    for (const name of names) {
      const [svg] = tags(html(<Icon name={name} />), 'svg');
      expect(attr(svg!, 'data-icon'), name).toBe(name);
      expect(attr(svg!, 'aria-hidden'), name).toBe('true');
    }
    const [labelled] = tags(html(<Icon name="lock" label="Lecture seule" />), 'svg');
    expect(attr(labelled!, 'role')).toBe('img');
    expect(attr(labelled!, 'aria-label')).toBe('Lecture seule');
    expect(attr(labelled!, 'aria-hidden')).toBeUndefined();
  });
});

describe('component CSS', () => {
  it('takes every colour from a custom property: no hex, rgb() or hsl() literals', () => {
    const dir = fileURLToPath(new URL('../src/components/', import.meta.url));
    const files = readdirSync(dir).filter((f) => f.endsWith('.module.css'));
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const f of files) {
      const css = readFileSync(`${dir}${f}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      expect(css, f).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|(?<![\w-])(white|black)(?![\w-])/i);
    }
  });
});
