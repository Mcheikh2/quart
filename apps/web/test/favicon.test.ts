import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tokens } from '@quart/ui-tokens';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const paths = (svg: string) => [...svg.matchAll(/\bd="([^"]+)"/g)].map((m) => m[1]!);

describe('favicon', () => {
  it('app/icon.svg is the 16 px mark from @quart/ui-tokens, with a dark-tab variant', () => {
    const icon = read('../src/app/icon.svg');
    expect(icon).toContain('viewBox="0 0 32 32"');
    // Browser tabs show it at 16 px, so it uses the pixel-snapped variant.
    expect(paths(icon)).toEqual(paths(read('../../../packages/ui-tokens/brand/mark-16.svg')));
    // On a dark tab strip the ink dial would disappear: it turns white, cobalt lightens.
    expect(icon).toMatch(/@media\s*\(prefers-color-scheme:\s*dark\)/);
    expect(icon).toContain('#FFFFFF');
    expect(icon).toContain('#5C74FF');
    expect(icon).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
  });

  it('names the dark-tab cobalt after its token (an SVG favicon cannot read CSS variables)', () => {
    const icon = read('../src/app/icon.svg');
    const dark = /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{(.*)\}/s.exec(icon)?.[1] ?? '';
    expect(dark).toMatch(/#5C74FF\s*\/\*\s*--cobalt-on-dark\s*\*\//);
    expect(tokens.color['cobalt-on-dark']).toBe('#5C74FF');
  });
});
