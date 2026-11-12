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

/** The plain `selector { body }` rules of a stylesheet, in order (comments dropped, at-rules skipped). */
function rules(css: string): Array<{ selector: string; body: string }> {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim(), body: m[2]! }));
}

const componentCss = (file: string) =>
  readFileSync(fileURLToPath(new URL(`../src/components/${file}`, import.meta.url)), 'utf8');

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
    // the label is still there, named and tied to the input...
    const [label] = tags(out, 'label');
    expect(attr(label!, 'for')).toBe(attr(tags(out, 'input')[0]!, 'id'));
    expect(out).toMatch(/<label[^>]*>Rechercher une entreprise<\/label>/);
    // ...and the field says its label is hidden, which its stylesheet turns into a visually hidden label
    expect(attr(tags(out, 'div')[0]!, 'data-label-hidden')).toBe('true');
    expect(attr(tags(html(<Field label="Nom" />), 'div')[0]!, 'data-label-hidden')).toBeUndefined();
    const hidden = rules(componentCss('Field.module.css')).find((r) => r.selector.includes('[data-label-hidden]') && r.selector.includes('.label'));
    expect(hidden?.body).toMatch(/clip-path:\s*inset\(50%\)/);
    expect(hidden?.body).toMatch(/position:\s*absolute/);
  });

  it('puts an end control inside the box, after the input (a show-password toggle)', () => {
    const out = html(
      <Field label="Mot de passe" type="password" end={<button type="button" aria-label="Afficher le mot de passe" />} />,
    );
    expect(out).toMatch(/<input[^>]*type="password"[^>]*\/><button type="button" aria-label="Afficher le mot de passe"><\/button><\/span>/);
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

  it('takes grouped options as children instead of a flat list (the time zones)', () => {
    const out = html(
      <Select label="Fuseau horaire" name="timezone" defaultValue="Europe/Paris">
        <optgroup label="Courants">
          <option value="Africa/Tunis">Tunis</option>
        </optgroup>
        <optgroup label="Tous">
          <option value="Europe/Paris">Paris</option>
        </optgroup>
      </Select>,
    );
    expect(tags(out, 'optgroup').map((g) => attr(g, 'label'))).toEqual(['Courants', 'Tous']);
    expect(tags(out, 'option').map((o) => attr(o, 'value'))).toEqual(['Africa/Tunis', 'Europe/Paris']);
    expect(tags(out, 'option')[1]).toContain('selected');
    expect(out).toContain('data-icon="chevron-down"');
  });

  it('ties a hint and an error to the select, like Field (the hint may hold markup)', () => {
    const out = html(
      <Select
        label="Fuseau horaire"
        id="tz"
        options={[{ value: 'Africa/Tunis', label: 'Tunis' }]}
        hint={
          <>
            Il est <b>14:32</b> à Tunis.
          </>
        }
        error="Choisissez un fuseau horaire dans la liste."
      />,
    );
    const [select] = tags(out, 'select');
    expect(attr(select!, 'aria-invalid')).toBe('true');
    expect(attr(select!, 'aria-describedby')).toBe('tz-hint tz-error');
    expect(textOf(out, 'tz-hint')).toBe('Il est 14:32 à Tunis.');
    expect(out).toMatch(/id="tz-hint"[^>]*>Il est <b>14:32<\/b> à Tunis\.</);
    expect(textOf(out, 'tz-error')).toBe('Choisissez un fuseau horaire dans la liste.');
    expect(out).toMatch(/<p id="tz-error"[^>]*role="alert"/);
    // the error carries the triangle mark, as in Field
    expect(out).toMatch(/id="tz-error"[^>]*><svg[^>]*data-icon="triangle"/);

    const [plain] = tags(html(<Select label="Équipe" options={[]} />), 'select');
    expect(attr(plain!, 'aria-invalid')).toBeUndefined();
    expect(attr(plain!, 'aria-describedby')).toBeUndefined();
  });

  it('an invalid Select turns vermilion, and focus still wins', () => {
    const all = rules(componentCss('Select.module.css'));
    const invalid = all.findIndex((r) => r.selector.includes('[aria-invalid') && /border-color:\s*var\(--verm\)/.test(r.body));
    const focus = all.findIndex((r) => r.selector.includes(':focus-visible'));
    expect(invalid, 'an invalid rule').toBeGreaterThanOrEqual(0);
    expect(invalid).toBeLessThan(focus);
  });
});

describe('focus ring on Field and Select', () => {
  const ring = (body: string) =>
    /outline:\s*2px solid var\(--cobalt\)/.test(body) && /outline-offset:\s*2px/.test(body);

  it('a focused Field shows the 2 px cobalt ring, 2 px out, and focus beats the invalid look', () => {
    const all = rules(componentCss('Field.module.css'));
    const focus = all.findIndex((r) => r.selector.includes(':focus') && ring(r.body));
    expect(focus, 'a :focus rule with the ring').toBeGreaterThanOrEqual(0);
    expect(all[focus]!.body).toMatch(/border-color:\s*var\(--cobalt\)/);
    // same specificity, so the later rule wins: every invalid rule must come before the focus one
    const invalid = all.flatMap((r, i) => (r.selector.includes('[data-invalid]') && !r.selector.includes(':focus') ? [i] : []));
    expect(invalid.length).toBeGreaterThan(0);
    for (const i of invalid) expect(i, all[i]!.selector).toBeLessThan(focus);
    // and no invalid rule restyles the focused box afterwards
    for (const r of all.slice(focus + 1)) {
      if (r.selector.includes('[data-invalid]')) expect(r.body, r.selector).not.toMatch(/outline|border-color/);
    }
  });

  it('a focused Select shows the 2 px cobalt ring, 2 px out', () => {
    const focus = rules(componentCss('Select.module.css')).find((r) => r.selector.includes(':focus') && ring(r.body));
    expect(focus, 'a :focus rule with the ring').toBeTruthy();
    expect(focus!.body).not.toMatch(/outline:\s*none/);
  });

  it('a focused tab keeps the ring inside its own box: it fills a bar (or a scrolling strip) that clips', () => {
    const focus = rules(componentCss('Tabs.module.css')).find((r) => r.selector === '.tab:focus-visible');
    expect(focus, 'a .tab:focus-visible rule').toBeTruthy();
    const offset = /outline-offset:\s*(-?[\d.]+)px/.exec(focus!.body)?.[1];
    expect(Number(offset)).toBeLessThan(0);
    // otherwise the global ring (2 px cobalt): never removed
    expect(focus!.body).not.toMatch(/outline:\s*none/);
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

  it('can fill its row, its options sharing the width (the invite panel role)', () => {
    const items = [
      { value: 'employee', label: 'Membre' },
      { value: 'manager', label: 'Manager' },
    ];
    const [full] = tags(html(<Segmented label="Rôle" name="role" value="employee" items={items} full />), 'div');
    expect(attr(full!, 'data-full')).toBe('true');
    const [plain] = tags(html(<Segmented label="Rôle" name="role" value="employee" items={items} />), 'div');
    expect(attr(plain!, 'data-full')).toBeUndefined();
    const css = rules(componentCss('Segmented.module.css'));
    expect(css.some((r) => r.selector.includes('[data-full]') && /display:\s*flex/.test(r.body))).toBe(true);
  });
});

describe('Toast', () => {
  it('shows the message with its action and a way to close it', () => {
    const out = html(
      <Toast message="Temps manuel approuvé." action={{ label: 'Annuler', onClick: noop }} onClose={noop} />,
    );
    expect(out).toContain('Temps manuel approuvé.');
    const buttons = tags(out, 'button');
    expect(buttons).toHaveLength(2);
    expect(out).toMatch(/<button[^>]*>Annuler<\/button>/);
    expect(attr(buttons[1]!, 'aria-label')).toBeTruthy();
  });

  it('renders its live region empty, apart from the buttons, so the message is announced when it arrives', () => {
    const out = html(
      <Toast message="Temps manuel approuvé." action={{ label: 'Annuler', onClick: noop }} onClose={noop} />,
    );
    // the status region is there from the first render, with nothing in it yet (test/dialog.dom.test.tsx
    // checks the message lands in it after mount)
    expect(out).toMatch(/<(\w+)[^>]*role="status"[^>]*><\/\1>/);
    expect(out.match(/role="status"/g)).toHaveLength(1);
    // the visible copy is not read a second time
    expect(out).toMatch(/<\w+[^>]*aria-hidden="true"[^>]*>Temps manuel approuvé\.<\/\w+>/);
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
    // the selected row is told to assistive tech too, not only drawn
    expect(tags(out, 'tr').map((tr) => attr(tr, 'aria-current'))).toEqual([undefined, undefined, 'true']);
    expect(tags(out, 'td').map((td) => attr(td, 'data-align'))).toEqual(['end', 'end']);
  });

  it('arrives from the server as a plain captioned table: the scroller is a stop only once it overflows', () => {
    const out = html(
      <Table label="Personnes" className="wide">
        <Table.Row>
          <Table.Cell header="row">Sara Mansour</Table.Cell>
        </Table.Row>
      </Table>,
    );
    // nothing is measured on the server, so no region and no tab stop yet (table.dom.test.tsx
    // covers the browser); the caption, with an id the region can point at, is there already
    expect(tags(out, 'div').filter((d) => attr(d, 'role') === 'region')).toEqual([]);
    expect(out).not.toMatch(/tabindex=/);
    const [caption] = tags(out, 'caption');
    expect(attr(caption!, 'id')).toBeTruthy();
    expect(out).toMatch(/<caption[^>]*>Personnes<\/caption>/);
    expect(attr(tags(out, 'table')[0]!, 'class')).toMatch(/\bwide\b/);
    // the scroller sits in a frame that draws the same 2 px cobalt ring above the cells (a row's
    // wash would paint over the scroller's own outline), as Today's time card does
    const css = rules(componentCss('Table.module.css'));
    const focus = css.find((r) => r.selector.includes(':focus-visible') && r.selector.includes('::after'));
    expect(focus?.body).toMatch(/box-shadow:\s*inset 0 0 0 2px var\(--cobalt\)/);
    expect(focus?.body).toMatch(/pointer-events:\s*none/);
    const inset = css.find((r) => /^\.sheet:focus-visible$/.test(r.selector));
    expect(inset?.body).toMatch(/outline-offset:\s*-2px/);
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
    'archive',
    'mail',
    'plus',
    'sign-out',
    'key',
    'eye',
    'eye-off',
    'copy',
    'phone',
    'users',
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
  /** CSS named and system colours; only transparent, currentColor and inherit are allowed. */
  const NAMED = `aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet
    brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan
    darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred
    darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink
    deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold
    goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush
    lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey
    lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime
    limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen
    mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
    navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise
    palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue
    saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow
    springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen
    accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext field fieldtext
    graytext highlight highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext`
    .split(/\s+/)
    .filter(Boolean);
  const named = new RegExp(`(?<![\\w-])(${NAMED.join('|')})(?![\\w-])`, 'i');
  const functions = /(?<![\w-])(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i;

  /** Every declared value of a stylesheet, custom-property references removed. */
  const values = (css: string) =>
    [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/[\w-]+\s*:\s*([^;{}]+);/g)].map((m) =>
      m[1]!.replace(/var\(--[\w-]+\)/g, 'var()'),
    );

  it('the guard itself catches every colour literal form', () => {
    const caught = ['#fff', 'rgb(0 0 0)', 'rgba(0,0,0,.5)', 'hsl(0 0% 0%)', 'oklch(70% 0.1 250)', 'lab(50 0 0)', 'color(srgb 1 0 0)', 'red', 'Gray', 'white'];
    for (const v of caught) expect(functions.test(v) || named.test(v) || /#[0-9a-f]{3,8}\b/i.test(v), v).toBe(true);
    const allowed = ['transparent', 'currentColor', 'inherit', 'color-mix(in srgb, var() 16%, transparent)', 'nowrap', 'ease-out'];
    for (const v of allowed) expect(functions.test(v) || named.test(v) || /#[0-9a-f]{3,8}\b/i.test(v), v).toBe(false);
  });

  it('takes every colour from a custom property: no hex, colour functions or named colours', () => {
    const dir = fileURLToPath(new URL('../src/components/', import.meta.url));
    const files = readdirSync(dir).filter((f) => f.endsWith('.module.css'));
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const f of files) {
      for (const v of values(readFileSync(`${dir}${f}`, 'utf8'))) {
        expect(v, `${f}: ${v}`).not.toMatch(/#[0-9a-f]{3,8}\b/i);
        expect(v, `${f}: ${v}`).not.toMatch(functions);
        expect(v, `${f}: ${v}`).not.toMatch(named);
      }
    }
  });
});
