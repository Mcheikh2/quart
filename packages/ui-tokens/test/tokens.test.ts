import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tokens, cssVars } from '../src/index';

const file = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const read = (rel: string) => readFileSync(file(rel), 'utf8');

/** The `--name: value` pairs declared on `:root` in tokens.css. */
function declared(css: string): Record<string, string> {
  const root = /:root\s*\{([^}]*)\}/.exec(css);
  if (!root) throw new Error('tokens.css has no :root block');
  const out: Record<string, string> = {};
  for (const m of root[1]!.matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

describe('@quart/ui-tokens', () => {
  it('tokens.css and tokens agree', () => {
    expect(declared(read('src/tokens.css'))).toEqual(cssVars(tokens));
  });

  it('declares the Graduation colours verbatim', () => {
    expect(tokens.color).toMatchObject({
      paper: '#FFFFFF',
      frost: '#F2F4F7',
      rule: '#E2E6EC',
      rule2: '#C9D0DA',
      steel: '#5B6577',
      ink: '#131A26',
      cobalt: '#2340F0',
      'cobalt-d': '#1A31C9',
      wash: '#EDF0FE',
      verm: '#C2410C',
      'verm-w': '#FDF0E8',
      idle: '#8C96A8',
    });
  });

  it('names the cobalt used on dark surfaces (dark favicon, dark tray icons)', () => {
    expect(tokens.color['cobalt-on-dark']).toBe('#5C74FF');
    expect(declared(read('src/tokens.css'))['cobalt-on-dark']).toBe('#5C74FF');
  });

  it('has a pill tint pair for every tone', () => {
    const vars = cssVars(tokens);
    for (const tone of ['work', 'idle', 'late', 'off', 'stop', 'trial', 'active', 'ro', 'susp']) {
      expect(vars[`pill-${tone}-bg`], tone).toBeTruthy();
      expect(vars[`pill-${tone}-fg`], tone).toBeTruthy();
    }
  });

  it('declares widths, radii, spacing and the floating shadow', () => {
    expect(cssVars(tokens)).toMatchObject({
      'w-num': '82%',
      'w-timer': '78%',
      'w-logo': '88%',
      'r-bar': '2px',
      'r-tag': '4px',
      'r-ctl': '6px',
      'r-sheet': '10px',
      row: '56px',
      ctl: '32px',
      gutter: '24px',
      'shadow-float': '0 12px 28px -10px rgba(19, 26, 38, 0.45)',
    });
  });

  it('loads Instrument Sans from the bundled file only', () => {
    const css = read('src/fonts.css');
    expect(css).toContain('font-family: "Instrument Sans"');
    expect(css).toContain('url("../fonts/InstrumentSans-Variable.woff2") format("woff2")');
    expect(css).toContain('font-weight: 400 700');
    expect(css).toContain('font-stretch: 75% 100%');
    expect(css).not.toMatch(/https?:/);
    const woff2 = readFileSync(file('fonts/InstrumentSans-Variable.woff2'));
    expect(woff2.subarray(0, 4).toString('latin1')).toBe('wOF2');
    expect(read('fonts/OFL.txt')).toContain('SIL Open Font License');
  });

  it('ships the mark in colour and in one colour', () => {
    const mark = read('brand/mark.svg');
    expect(mark).toContain('viewBox="0 0 32 32"');
    const colours = [...mark.matchAll(/(?:fill|stroke)="([^"]+)"/g)].map((m) => m[1]);
    expect(colours.length).toBeGreaterThan(0);
    for (const c of colours) expect(['#131A26', '#2340F0', '#FFFFFF', 'none']).toContain(c);
    const mono = read('brand/mark-mono.svg');
    expect(mono).toContain('viewBox="0 0 32 32"');
    for (const m of mono.matchAll(/(?:fill|stroke)="([^"]+)"/g)) expect(['currentColor', 'none']).toContain(m[1]);
  });

  it('ships the tray sources on their 16 and 32 px grids', () => {
    for (const size of [16, 32]) {
      for (const state of ['on', 'off']) {
        const rel = `brand/tray-${state}-${size}.svg`;
        expect(existsSync(file(rel)), rel).toBe(true);
        expect(read(rel)).toContain(`viewBox="0 0 ${size} ${size}"`);
      }
    }
  });
});
