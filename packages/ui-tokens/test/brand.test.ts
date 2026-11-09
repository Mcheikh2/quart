import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const file = (rel: string) => fileURLToPath(new URL(`../brand/${rel}`, import.meta.url));
const read = (rel: string) => readFileSync(file(rel), 'utf8');

const INK = '#131A26';
const COBALT = '#2340F0';
const PAPER = '#FFFFFF';

/** The value of an attribute on the root <svg> element. */
function rootAttr(svg: string, name: string): string | undefined {
  const root = /<svg\b([^>]*)>/.exec(svg);
  if (!root) throw new Error('not an SVG');
  return new RegExp(`\\b${name}="([^"]*)"`).exec(root[1]!)?.[1];
}

/** Every fill and stroke value, whether set as an attribute or in a style attribute. */
function paints(svg: string): string[] {
  const attrs = [...svg.matchAll(/\b(?:fill|stroke)="([^"]+)"/g)].map((m) => m[1]!);
  const styles = [...svg.matchAll(/\bstyle="([^"]*)"/g)].flatMap((m) =>
    [...m[1]!.matchAll(/(?:fill|stroke)\s*:\s*([^;]+)/g)].map((s) => s[1]!.trim()),
  );
  return [...attrs, ...styles];
}

/** The drawing elements (path, circle, line...) with their attributes. */
function shapes(svg: string): { tag: string; attrs: Record<string, string> }[] {
  return [...svg.matchAll(/<(path|circle|ellipse|line|polyline|polygon|rect)\b([^>]*)\/?>/g)].map((m) => ({
    tag: m[1]!,
    attrs: Object.fromEntries([...m[2]!.matchAll(/([\w-]+)="([^"]*)"/g)].map((a) => [a[1]!, a[2]!])),
  }));
}

/** Paint inherited from the nearest <g> isn't modelled: the brand files set paint on each shape. */
const fillOf = (s: { attrs: Record<string, string> }) => s.attrs.fill ?? '#000000';
const strokeOf = (s: { attrs: Record<string, string> }) => s.attrs.stroke ?? 'none';

describe('brand files', () => {
  it('mark.svg has a square viewBox and only uses ink, cobalt or paper', () => {
    const svg = read('mark.svg');
    expect(rootAttr(svg, 'viewBox')).toBe('0 0 32 32');
    const used = paints(svg);
    expect(used.length).toBeGreaterThan(0);
    for (const c of used) expect([INK, COBALT, PAPER, 'none']).toContain(c);
    expect(svg).not.toMatch(/<style|class=/);
  });

  it('mark-mono.svg only uses currentColor or none', () => {
    const svg = read('mark-mono.svg');
    expect(rootAttr(svg, 'viewBox')).toBe('0 0 32 32');
    const used = paints(svg);
    expect(used.length).toBeGreaterThan(0);
    for (const c of used) expect(['currentColor', 'none']).toContain(c);
  });

  it('the dial is an ink ring with ticks, not a filled disc, and the quarter is a filled cobalt sector', () => {
    const all = shapes(read('mark.svg'));
    const ink = all.filter((s) => strokeOf(s) === INK || fillOf(s) === INK);
    expect(ink.length).toBeGreaterThan(0);
    // Nothing in ink is filled: the dial and its ticks are strokes.
    for (const s of ink) {
      expect(fillOf(s), JSON.stringify(s)).toBe('none');
      expect(strokeOf(s)).toBe(INK);
    }
    const cobalt = all.filter((s) => fillOf(s) === COBALT || strokeOf(s) === COBALT);
    expect(cobalt).toHaveLength(1);
    expect(strokeOf(cobalt[0]!)).toBe('none');
    // The ticks at 12, 3, 6 and 9 o'clock: at least the ring plus four short strokes' worth of segments.
    const inkPath = ink.map((s) => s.attrs.d ?? '').join(' ');
    expect((inkPath.match(/[Mm]/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it('mark-mono.svg draws the same shapes as mark.svg', () => {
    const geometry = (rel: string) => shapes(read(rel)).map((s) => s.attrs.d);
    expect(geometry('mark-mono.svg')).toEqual(geometry('mark.svg'));
  });

  it('wordmark.svg contains the text "quart" as outlined paths, not a <text> element', () => {
    const svg = read('wordmark.svg');
    expect(svg).not.toMatch(/<text\b|<tspan\b|font-family|@font-face/);
    const viewBox = rootAttr(svg, 'viewBox')?.split(/\s+/).map(Number);
    expect(viewBox).toHaveLength(4);
    expect(viewBox![3]).toBe(32);
    expect(viewBox![2]).toBeGreaterThan(viewBox![3]!);
    // One outlined glyph per letter, in reading order.
    const glyphs = [...svg.matchAll(/<path\b[^>]*\bdata-glyph="([^"]+)"[^>]*\bd="([^"]+)"/g)];
    expect(glyphs.map((g) => g[1]).join('')).toBe('quart');
    for (const g of glyphs) expect(g[2]!.length).toBeGreaterThan(20);
    for (const c of paints(svg)) expect([INK, COBALT, PAPER, 'none']).toContain(c);
    expect(svg).toContain('aria-label="Quart"');
  });

  it('wordmark.svg carries the mark exactly as mark.svg draws it', () => {
    const marks = shapes(read('mark.svg')).map((s) => s.attrs.d);
    const inWordmark = shapes(read('wordmark.svg')).map((s) => s.attrs.d);
    for (const d of marks) expect(inWordmark).toContain(d);
  });

  it('the tray sources: on is the ring plus the cobalt quarter, off is the ring alone', () => {
    for (const size of [16, 32]) {
      const on = shapes(read(`tray-on-${size}.svg`));
      const off = shapes(read(`tray-off-${size}.svg`));
      // Shape tells them apart, not only colour: macOS template images turn cobalt black.
      expect(on.filter((s) => fillOf(s) === COBALT), `on ${size}`).toHaveLength(1);
      expect(off.filter((s) => fillOf(s) !== 'none'), `off ${size}`).toHaveLength(0);
      for (const s of off) expect(strokeOf(s)).toBe(INK);
      // The ring itself is the same in both states.
      const ring = (list: typeof on) => list.filter((s) => strokeOf(s) === INK).map((s) => s.attrs.d);
      expect(ring(on)).toEqual(ring(off));
    }
  });

  it('mark-16.svg, the 16 px variant, keeps the 32 grid, the colours and the ring-plus-quarter shape', () => {
    expect(existsSync(file('mark-16.svg'))).toBe(true);
    const svg = read('mark-16.svg');
    expect(rootAttr(svg, 'viewBox')).toBe('0 0 32 32');
    for (const c of paints(svg)) expect([INK, COBALT, PAPER, 'none']).toContain(c);
    const all = shapes(svg);
    expect(all.filter((s) => fillOf(s) === COBALT)).toHaveLength(1);
    for (const s of all.filter((x) => strokeOf(x) === INK)) expect(fillOf(s)).toBe('none');
    // Snapped for 16 px (one unit = half a pixel): whole units only, with stroke edges on whole pixels.
    for (const s of all) {
      for (const n of (s.attrs.d ?? '').match(/-?\d+(?:\.\d+)?/g) ?? []) expect(Number(n) % 1, s.attrs.d).toBe(0);
    }
  });
});
