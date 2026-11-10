import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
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
      const runtime = [...src(file).matchAll(/^import\s+(?!type\b)[^;]*?from\s+'([^']+)';/gm)].map((m) => m[1]);
      for (const spec of runtime) expect(spec, `${file} imports ${spec}`).toMatch(/^(@quart\/shared|@\/server\/role-rules)$/);
    }
    // permissions.ts keeps one table: it takes roleCan and the rules from role-rules
    expect(src('server/permissions.ts')).toMatch(/from '@\/server\/role-rules'/);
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
    const markup = html(<InviteForm locale="fr" company="Medina Digital" action={async () => ({})} />);
    expect(controls(markup).map((c) => c.name)).toEqual(['name', 'password']);
    expect(markup).toContain(`>${t('fr', 'auth.invite.submit', { company: 'Medina Digital' })}</button>`);
  });
});
