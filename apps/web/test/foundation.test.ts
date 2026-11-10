import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitEnabled } from '@/app/kit/enabled';
// imported before NODE_ENV is stubbed, so React keeps its development JSX runtime
import Kit from '@/app/kit/page';

// /kit waits for a request (`connection()`) before reading QUART_SHOW_KIT; there is none here.
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  connection: async () => {},
}));

const src = fileURLToPath(new URL('../src/', import.meta.url));
const read = (rel: string) => readFileSync(join(src, rel), 'utf8');

/** Every .ts/.tsx/.css file under `dir`. */
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(tsx?|css)$/.test(name) ? [path] : [];
  });
}

/** The modules a file imports for their side effects (`import 'x';`), in order. */
const sideEffectImports = (code: string) => [...code.matchAll(/^import\s+'([^']+)';/gm)].map((m) => m[1]);

describe('Graduation web foundation', () => {
  it('the root layout loads the local font and the tokens before globals.css', () => {
    expect(sideEffectImports(read('app/layout.tsx'))).toEqual([
      '@quart/ui-tokens/fonts.css',
      '@quart/ui-tokens/tokens.css',
      './globals.css',
    ]);
  });

  it('global-error, which replaces the root layout, brings the same styles', () => {
    expect(sideEffectImports(read('app/global-error.tsx'))).toEqual([
      '@quart/ui-tokens/fonts.css',
      '@quart/ui-tokens/tokens.css',
      './globals.css',
    ]);
  });

  it('never fetches a font from Google: no next/font/google, no Archivo', () => {
    expect(existsSync(join(src, 'app/fonts.ts'))).toBe(false);
    for (const file of files(src)) {
      const code = readFileSync(file, 'utf8');
      expect(code, file).not.toMatch(/next\/font\/google|fonts\.(googleapis|gstatic)\.com|archivo/i);
    }
  });

  it('globals.css sets the Graduation base and the .n numeric utility', () => {
    const css = read('app/globals.css');
    // the block for body alone, after the `html, body` reset
    const body = /\}\s*body\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(body).toMatch(/background:\s*var\(--frost\)/);
    expect(body).toMatch(/color:\s*var\(--ink\)/);
    expect(body).toMatch(/font-family:\s*var\(--font-sans\)/);
    expect(body).toMatch(/font-size:\s*14px/);
    expect(body).toMatch(/line-height:\s*20px/);
    const n = /\.n\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(n).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(n).toMatch(/font-stretch:\s*var\(--w-num\)/);
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--cobalt\)[^}]*outline-offset:\s*2px/);
  });
});

describe('/kit', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is shown in development and tests, and in production only with QUART_SHOW_KIT', () => {
    expect(kitEnabled({ NODE_ENV: 'development' })).toBe(true);
    expect(kitEnabled({ NODE_ENV: 'test' })).toBe(true);
    expect(kitEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(kitEnabled({ NODE_ENV: 'production', QUART_SHOW_KIT: '' })).toBe(false);
    expect(kitEnabled({ NODE_ENV: 'production', QUART_SHOW_KIT: '1' })).toBe(true);
    expect(kitEnabled({ NODE_ENV: 'production', QUART_SHOW_KIT: 'true' })).toBe(true);
  });

  it('stays off in production for any other value: QUART_SHOW_KIT=0 means off', () => {
    for (const value of ['0', 'false', 'no', 'off', 'yes', ' 1']) {
      expect(kitEnabled({ NODE_ENV: 'production', QUART_SHOW_KIT: value }), value).toBe(false);
    }
  });

  it('is a 404 in production with QUART_SHOW_KIT=0', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('QUART_SHOW_KIT', '0');
    await expect(Kit()).rejects.toMatchObject({ digest: expect.stringMatching(/404/) });
  });

  it('is a 404 in production without QUART_SHOW_KIT', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('QUART_SHOW_KIT', '');
    await expect(Kit()).rejects.toMatchObject({ digest: expect.stringMatching(/404/) });
  });
});
