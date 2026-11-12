import { describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { t } from '@quart/shared';
import type { Viewer } from '@/server/auth/viewer';

// The signed-in shell reads the viewer and the company from the request; here they are fixed.
const mocks = vi.hoisted(() => ({
  viewer: {
    userId: 'u1',
    name: 'Sami Ferchichi',
    locale: 'fr',
    timezone: 'Africa/Tunis',
    isSuperAdmin: false,
    membershipId: 'm1',
    companyId: 'c1',
    role: 'owner',
    companyStatus: 'active',
    companyFrozenSince: null,
  } as Viewer,
  pathname: '/team',
}));
vi.mock('@/server/web-session', () => ({
  requireWebViewer: async () => mocks.viewer,
  getWebViewer: async () => mocks.viewer,
}));
vi.mock('@/app/(app)/data', () => ({ getCompanyName: async () => 'Medina Digital' }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  usePathname: () => mocks.pathname,
}));

import AppLayout from '@/app/(app)/layout';
import { navItems } from '@/app/(app)/nav';
import { InviteForm } from '@/app/(auth)/invite/[token]/InviteForm';
import { longDate } from '@/app/(auth)/invite/[token]/long-date';
import { LoginForm } from '@/app/(auth)/login/LoginForm';
import { SignupForm } from '@/app/(auth)/signup/SignupForm';
import { StatusPage } from '@/app/StatusPage';
import { MarkMono, Wordmark } from '@/components/Wordmark';

const html = (node: ReactElement) => renderToStaticMarkup(node);

/** Every opening tag named `tag` in `markup`. */
const tags = (markup: string, tag: string) => markup.match(new RegExp(`<${tag}\\b[^>]*>`, 'g')) ?? [];

/** The value of `name` in one opening tag. */
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];

/** The `d` of every path, in order. */
const paths = (markup: string) => [...markup.matchAll(/\sd="([^"]+)"/g)].map((m) => m[1]);

const brand = (file: string) =>
  readFileSync(fileURLToPath(new URL(`../../../packages/ui-tokens/brand/${file}`, import.meta.url)), 'utf8');

const src = (file: string) => readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), 'utf8');

describe('navItems', () => {
  it('navItems lists only built pages and marks the current one', () => {
    const items = navItems({ role: 'owner' }, '/team', 'fr');
    // today's TopNav, in its order: Today, then Projects, Team and Settings by permission
    expect(items.map((i) => i.href)).toEqual(['/today', '/projects', '/team', '/settings']);
    expect(items.map((i) => i.label)).toEqual([
      t('fr', 'nav.today'),
      t('fr', 'nav.projects'),
      t('fr', 'nav.team'),
      t('fr', 'nav.settings'),
    ]);
    expect(items.filter((i) => i.current).map((i) => i.href)).toEqual(['/team']);

    // a page under a section keeps the section current; a longer name that only shares the prefix does not
    expect(navItems({ role: 'owner' }, '/projects/p1', 'en').filter((i) => i.current).map((i) => i.href)).toEqual([
      '/projects',
    ]);
    expect(navItems({ role: 'owner' }, '/teams', 'en').some((i) => i.current)).toBe(false);
    expect(navItems({ role: 'owner' }, '/today', 'en')[0]).toEqual({ href: '/today', label: 'Today', current: true });
  });

  it('navItems hides pages an employee cannot open', () => {
    expect(navItems({ role: 'employee' }, '/today', 'fr').map((i) => i.href)).toEqual(['/today']);
    // the same rules as before: projects for managers up, people and settings for owners and admins
    expect(navItems({ role: 'manager' }, '/today', 'fr').map((i) => i.href)).toEqual(['/today', '/projects']);
    expect(navItems({ role: 'admin' }, '/today', 'fr').map((i) => i.href)).toEqual([
      '/today',
      '/projects',
      '/team',
      '/settings',
    ]);
  });

  it('runs in the browser too: nav.ts and the role table it uses import no server I/O', () => {
    for (const file of ['app/(app)/nav.ts', 'server/role-rules.ts']) {
      const { runtime } = moduleImports(src(file));
      for (const spec of runtime) expect(spec, `${file} imports ${spec}`).toMatch(/^(@quart\/shared|@\/server\/role-rules)$/);
    }
    // permissions.ts keeps one table: it takes roleCan and the rules from role-rules
    expect(src('server/permissions.ts')).toMatch(/from '@\/server\/role-rules'/);
  });
});

/*
 * What the browser loads: every 'use client' module under src/app and src/components, and every
 * module of ours they load at run time, followed through. Type-only imports are erased, and a
 * 'use server' module reaches the browser as references only, so the walk skips both.
 */
const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const relToSrc = (file: string) => relative(SRC, file).split(sep).join('/');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

const withoutComments = (code: string) => code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const directive = (code: string, name: string) => new RegExp(`^\\s*['"]${name}['"]`).test(withoutComments(code));

/** The specifiers a module loads at run time, and those it names for types only. */
function moduleImports(code: string): { runtime: string[]; types: string[] } {
  const runtime: string[] = [];
  const types: string[] = [];
  const plain = withoutComments(code);
  const statement = /(?:^|[;\n])\s*(?:import|export)\s+(type\s+)?([\w$*{},\s]*?)\s*(?:from\s*)?['"]([^'"]+)['"]/g;
  for (const [, typeKeyword, clause = '', spec] of plain.matchAll(statement)) {
    const names = /^\{([\s\S]*)\}$/.exec(clause.trim())?.[1]?.split(',').map((n) => n.trim()).filter(Boolean);
    const typeOnly = Boolean(typeKeyword) || (names !== undefined && names.length > 0 && names.every((n) => n.startsWith('type ')));
    (typeOnly ? types : runtime).push(spec!);
  }
  for (const [, spec] of plain.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) runtime.push(spec!);
  return { runtime, types };
}

/** Our module behind a specifier (`@/…` or relative), or null for a package or a stylesheet. */
function resolveModule(from: string, spec: string): string | null {
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : spec.startsWith('.') ? join(dirname(from), spec) : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && statSync(candidate).isFile() && /\.tsx?$/.test(candidate)) return candidate;
  }
  return null;
}

const SERVER_ONLY = /^(@\/server\/db(\/|$)|drizzle-orm|postgres(\/|$)|@electric-sql\/|node:)/;

describe('the browser bundle', () => {
  const entries = [...sourceFiles(join(SRC, 'app')), ...sourceFiles(join(SRC, 'components'))].filter((f) =>
    directive(readFileSync(f, 'utf8'), 'use client'),
  );

  it('reads imports the way the bundler does (the guard below relies on it)', () => {
    const code = [
      "'use client';",
      "import a, { b } from '@/x/a';",
      "import type { C } from '@/server/db/schema';",
      "import { type D, type E } from 'drizzle-orm';",
      "import { type F, g } from 'postgres';",
      "export { h } from 'node:fs';",
      "export type { I } from '@/server/db/client';",
      "import {\n  j,\n  k,\n} from './multi';",
      "import './side-effect.css';",
      "// import { z } from 'commented-out';",
      "const m = await import('@electric-sql/pglite');",
    ].join('\n');
    expect(moduleImports(code)).toEqual({
      runtime: ['@/x/a', 'postgres', 'node:fs', './multi', './side-effect.css', '@electric-sql/pglite'],
      types: ['@/server/db/schema', 'drizzle-orm', '@/server/db/client'],
    });
  });

  it('no server code reaches the browser: every client module, and what it loads at run time', () => {
    expect(entries.map(relToSrc)).toEqual(expect.arrayContaining(['app/(app)/TopNav.tsx', 'app/(auth)/login/LoginForm.tsx']));
    const seen = new Set<string>();
    const leaks: string[] = [];
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const code = readFileSync(file, 'utf8');
      if (directive(code, 'use server')) return;
      for (const spec of moduleImports(code).runtime) {
        if (SERVER_ONLY.test(spec)) leaks.push(`${relToSrc(file)} -> ${spec}`);
        const next = resolveModule(file, spec);
        if (next) visit(next);
      }
    };
    entries.forEach(visit);
    expect(leaks).toEqual([]);
    // the walk does reach the nav's role table and Today's filters, and stops at the server actions
    expect([...seen].map(relToSrc)).toEqual(
      expect.arrayContaining([
        'app/(app)/nav.ts',
        'server/role-rules.ts',
        'app/(app)/today/TodayFilter.tsx',
        'app/(app)/today/view.ts',
        'server/board-rules.ts',
      ]),
    );
  });

  it('a client module does not even name the database for a type: Role comes from role-rules', () => {
    for (const file of entries) {
      expect(moduleImports(readFileSync(file, 'utf8')).types.filter((s) => SERVER_ONLY.test(s)), relToSrc(file)).toEqual([]);
    }
    expect(moduleImports(src('app/(app)/TopNav.tsx')).types).toContain('@/server/role-rules');
  });
});

describe('the expired invitation', () => {
  it('keeps the day and the month together: a no-break space, never a plain one', () => {
    const at = new Date('2026-11-12T10:00:00Z');
    expect(longDate(at, 'Africa/Tunis', 'fr')).toBe('12\u00a0novembre');
    expect(longDate(at, 'Africa/Tunis', 'en')).toBe('November\u00a012');
    for (const locale of ['fr', 'en'] as const) expect(longDate(at, 'Africa/Tunis', locale)).not.toMatch(/ /);
    // written as an escape, so an editor can't turn it back into a plain space unseen
    expect(src('app/(auth)/invite/[token]/long-date.ts')).toContain("'\\u00a0'");
    // and the page uses it, with no copy of its own
    const page = src('app/(auth)/invite/[token]/page.tsx');
    expect(page).toContain("import { longDate } from './long-date';");
    expect(page).not.toMatch(/function longDate/);
  });
});

describe('FR / EN', () => {
  it('each language is at least a 24 × 24 px target, whatever its letters', () => {
    const css = readFileSync(fileURLToPath(new URL('../src/app/(auth)/LangSwitch.module.css', import.meta.url)), 'utf8');
    const opt = /\.opt\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(opt).toMatch(/min-width:\s*24px/);
    expect(opt).toMatch(/min-height:\s*24px/);
  });
});

describe('the signed-in shell', () => {
  it('the shell renders the wordmark with accessible name Quart and no search box', async () => {
    mocks.pathname = '/team';
    const markup = html(await AppLayout({ children: <p>page</p> }));
    const header = /<header\b[^>]*>([\s\S]*?)<\/header>/.exec(markup)?.[1] ?? '';

    // first in the bar: the wordmark, a link home to Today named by its svg
    expect(header).toMatch(/^<a [^>]*href="\/today"[^>]*><svg [^>]*role="img"[^>]*aria-label="Quart"/);
    expect(paths(header.slice(0, header.indexOf('</a>')))).toEqual(paths(brand('wordmark.svg')));

    // no search box (spec 4.1: hidden, not built)
    expect(markup).not.toMatch(/type="search"|role="search"|data-icon="search"|Rechercher/);

    // the tabs: the viewer's pages, the current one marked
    const nav = tags(markup, 'nav');
    expect(nav.map((n) => attr(n, 'aria-label'))).toEqual([t('fr', 'shell.nav')]);
    const current = tags(header, 'a').filter((a) => attr(a, 'aria-current') === 'page');
    expect(current.map((a) => attr(a, 'href'))).toEqual(['/team']);

    // FR / EN and the account menu on the right, then the page
    const fr = tags(header, 'button').find((b) => attr(b, 'value') === 'fr')!;
    expect([attr(fr, 'name'), attr(fr, 'aria-pressed')]).toEqual(['locale', 'true']);
    expect(header).toMatch(/<summary [^>]*aria-label="Votre compte"[^>]*>SF<\/summary>/);
    expect(markup).toMatch(/<main\b[^>]*><p>page<\/p><\/main>/);
  });
});

describe('Wordmark and MarkMono', () => {
  it('draw the brand files: wordmark.svg and mark-mono.svg, named Quart', () => {
    const word = html(<Wordmark />);
    expect(paths(word)).toEqual(paths(brand('wordmark.svg')));
    expect(tags(word, 'svg')[0]).toMatch(/role="img"/);
    expect(attr(tags(word, 'svg')[0]!, 'aria-label')).toBe('Quart');
    // 24 px tall in the top bar, at the file's proportions
    expect(attr(tags(word, 'svg')[0]!, 'height')).toBe('24');
    expect(attr(tags(word, 'svg')[0]!, 'width')).toBe(String((24 * 102.5) / 32));

    const mark = html(<MarkMono size={32} />);
    expect(paths(mark)).toEqual(paths(brand('mark-mono.svg')));
    expect(attr(tags(mark, 'svg')[0]!, 'aria-label')).toBe('Quart');
    expect(attr(tags(mark, 'svg')[0]!, 'width')).toBe('32');
    // one colour: everything is the text colour
    expect(mark).not.toMatch(/#[0-9a-f]{3,6}|var\(--cobalt\)/i);
  });
});

describe('StatusPage', () => {
  it('is one sheet under the mono mark at 32 px, a link home, with the page’s actions and note', () => {
    const markup = html(
      <StatusPage
        code="Erreur 404"
        title="Page introuvable"
        body="Cette page n'existe pas."
        actions={<a href="/login">Se connecter</a>}
        note="Référence : 42"
        footer={<span id="lang">FR EN</span>}
      />,
    );
    expect(markup).toMatch(/<a [^>]*href="\/"[^>]*><svg [^>]*width="32"[^>]*height="32"[^>]*role="img"[^>]*aria-label="Quart"/);
    expect(paths(markup)).toEqual(paths(brand('mark-mono.svg')));
    expect(markup).toMatch(/<h1\b[^>]*>Page introuvable<\/h1>/);
    expect(markup).toContain('Erreur 404');
    expect(markup).toContain('<a href="/login">Se connecter</a>');
    expect(markup).toContain('Référence : 42');
    expect(markup).toContain('<span id="lang">FR EN</span>');
    // one heading, and the old time-card strip (its now-line tag) is gone
    expect(tags(markup, 'h1')).toHaveLength(1);
    expect(markup).not.toContain('<em>');
  });
});

describe('auth forms keep their fields', () => {
  /** name → the input or select carrying it. */
  const controls = (markup: string) =>
    [...tags(markup, 'input'), ...tags(markup, 'select')].map((tag) => ({ tag, name: attr(tag, 'name') }));

  /** The text of the element whose id is `id`. */
  const textOf = (markup: string, id: string) =>
    new RegExp(`<(\\w+)[^>]*\\sid="${id}"[^>]*>([\\s\\S]*?)</\\1>`).exec(markup)?.[2]?.replace(/<[^>]+>/g, '');

  it('login: email and password, labelled, and the submit button', () => {
    const markup = html(<LoginForm locale="fr" />);
    expect(controls(markup).map((c) => c.name)).toEqual(['email', 'password']);
    expect(markup).toMatch(new RegExp(`<label [^>]*for="email"[^>]*>${t('fr', 'auth.login.email')}</label>`));
    expect(markup).toMatch(new RegExp(`<label [^>]*for="password"[^>]*>${t('fr', 'auth.login.password')}</label>`));
    expect(attr(tags(markup, 'input')[0]!, 'type')).toBe('email');
    expect(tags(markup, 'input')[1]).toMatch(/\sautocomplete="current-password"/i);
    const submit = tags(markup, 'button').filter((b) => attr(b, 'type') === 'submit');
    expect(submit).toHaveLength(1);
    expect(markup).toContain(`>${t('fr', 'auth.login.submit')}</button>`);
  });

  it('signup: the five fields, the language radios and the password hint tied to its input', () => {
    const markup = html(<SignupForm locale="en" nowIso="2026-11-10T12:00:00.000Z" />);
    const names = [...markup.matchAll(/<(?:input|select)\b[^>]*\sname="([^"]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(['companyName', 'ownerName', 'email', 'password', 'timezone', 'locale', 'locale']);
    const password = tags(markup, 'input').find((i) => attr(i, 'name') === 'password')!;
    const described = attr(password, 'aria-describedby')!;
    expect(textOf(markup, described)).toBe(t('en', 'auth.signup.passwordHint'));
    const radios = tags(markup, 'input').filter((i) => attr(i, 'name') === 'locale');
    expect(radios.map((r) => attr(r, 'value'))).toEqual(['fr', 'en']);
    expect(radios.filter((r) => / checked=""/.test(r)).map((r) => attr(r, 'value'))).toEqual(['en']);
    expect(markup).toMatch(/role="radiogroup"[^>]*aria-label="Language"/);
    expect(markup).toContain(`>${t('en', 'auth.signup.submit')}</button>`);
  });

  it('invite: name and password, and the button names the company', () => {
    const markup = html(<InviteForm locale="fr" company="Medina Digital" token="tok" email="rami.saidi@medinadigital.tn" />);
    expect(controls(markup).map((c) => c.name)).toEqual(['name', 'password']);
    expect(markup).toContain(`>${t('fr', 'auth.invite.submit', { company: 'Medina Digital' })}</button>`);
    // Clerk's bot check has its slot under the button (the sign-up forms only)
    expect(markup).toMatch(/<\/button><div id="clerk-captcha"[^>]*><\/div><\/form>/);
  });
});
