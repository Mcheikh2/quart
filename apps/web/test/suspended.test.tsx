/**
 * A suspended company's members sign in only to a page that says so (spec §5.3 and §5.3a). Every
 * customer page and server action goes through `requireWebViewer()`, which sends them to
 * `/suspended`; the page itself reads the viewer with `getWebViewer()`, so it never loops.
 */
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Viewer } from '@/server/auth/viewer';
import type { Db } from '@/server/db/client';
import { exportedActions, guardIsFirst, inlineServerActions, parse, serverActionModules, SRC_DIR } from './helpers/server-actions';

const m = vi.hoisted(() => ({ viewer: null as Viewer | null }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));
// whoever Clerk says is signed in, the viewer is m.viewer (null: none)
vi.mock('@/server/auth/viewer', () => ({ viewerFromClerkUser: async () => m.viewer }));
vi.mock('@/app/(app)/data', () => ({ getCompanyName: async () => 'Oasis Retail' }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect to ${url}`), { redirectedTo: url });
  },
}));

import SuspendedPage, { generateMetadata } from '@/app/(auth)/suspended/page';
import { setClerkForTests } from '@/server/auth/clerk';
import { createFakeClerk } from '@/server/auth/clerk-fake';
import { resetDbForTests, setDbForTests } from '@/server/db/client';
import { requireWebViewer } from '@/server/web-session';

const viewer = (over: Partial<Viewer> = {}): Viewer => ({
  userId: 'u1',
  name: 'Rania Chaabane',
  locale: 'fr',
  timezone: 'Africa/Tunis',
  isSuperAdmin: false,
  membershipId: 'm1',
  companyId: 'c1',
  role: 'employee',
  companyStatus: 'suspended',
  companyFrozenSince: new Date('2026-10-20T09:00:00Z'),
  ...over,
});

beforeEach(() => {
  // viewerFromClerkUser is mocked: the database is never asked anything.
  setDbForTests({} as Db);
  const clerk = createFakeClerk();
  clerk.signIn('user_rania');
  setClerkForTests(clerk);
});
afterEach(() => {
  setClerkForTests(null);
  resetDbForTests();
  m.viewer = null;
  vi.unstubAllEnvs();
});

describe('requireWebViewer', () => {
  it('sends a suspended viewer to /suspended, and nobody to /login', async () => {
    m.viewer = viewer();
    await expect(requireWebViewer()).rejects.toMatchObject({ redirectedTo: '/suspended' });
    m.viewer = null;
    await expect(requireWebViewer()).rejects.toMatchObject({ redirectedTo: '/login' });
  });

  it('lets active and read-only viewers through', async () => {
    for (const companyStatus of ['active', 'read_only'] as const) {
      m.viewer = viewer({ companyStatus });
      expect(await requireWebViewer()).toEqual(m.viewer);
    }
  });
});

/* ---------- every customer server action goes through it ---------- */

describe('the suspended rule covers server actions called directly', () => {
  it('every customer server action asks for the viewer first', () => {
    // A server action can be posted to without opening its page, so the layout's check doesn't
    // cover it. Each one must ask for the viewer itself, as its FIRST statement:
    // requireWebViewer(), or runAction(), which starts with it (checked below). Modules are found
    // by their 'use server' directive, whatever their file name.
    const modules = serverActionModules().filter((mod) => mod.rel.startsWith('app/(app)/'));
    expect(modules.map((mod) => mod.rel).sort()).toEqual([
      'app/(app)/projects/actions.ts',
      'app/(app)/settings/actions.ts',
      'app/(app)/team/actions.ts',
    ]);
    let count = 0;
    for (const mod of modules) {
      const { actions, problems } = exportedActions(mod);
      expect(problems).toEqual([]);
      for (const fn of actions) {
        expect(guardIsFirst(fn, ['requireWebViewer', 'runAction']), `${mod.rel}: ${fn.name?.text}`).toBe(true);
        count++;
      }
    }
    // team 6, projects 4, settings 1: the scan saw them all
    expect(count).toBeGreaterThanOrEqual(11);
  });

  it('no customer page or component declares an inline server action', () => {
    expect(inlineServerActions().filter((at) => at.startsWith('app/(app)/'))).toEqual([]);
  });

  it('runAction asks for the viewer first, before it runs anything', () => {
    const file = parse(`${SRC_DIR}app/(app)/action.ts`);
    const run = file.statements.find(
      (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === 'runAction',
    );
    expect(run && guardIsFirst(run, ['requireWebViewer'])).toBe(true);
  });
});

/* ---------- the page ---------- */

const html = async () => renderToStaticMarkup(await SuspendedPage());

describe('/suspended', () => {
  it('says the account is suspended, links the seller, and shows who is signed in', async () => {
    m.viewer = viewer();
    const page = await html();
    expect(page).toContain('<h1');
    expect(page).toContain('Compte suspendu');
    // the same sentence as the desktop app (company.suspended), with the address as a link
    expect(page).toContain(
      'Le compte de votre entreprise est suspendu. Pour toute question, écrivez à <a href="mailto:contact@quart.app">contact@quart.app</a>.',
    );
    expect(page).toContain('Le suivi du temps est arrêté sur tous les appareils. Les heures déjà suivies sont conservées.');
    expect(page).toContain('Rania Chaabane');
    expect(page).toContain('Oasis Retail');
    expect(page).toContain('>RC<');
    // sign-out still works: a form posting the existing logout action
    expect(page).toMatch(/<form[^>]*>[\s\S]*<button type="submit"[^>]*>[\s\S]*Se déconnecter<\/button>/);
    // no tabs, no other way in
    expect(page).not.toContain('href="/today"');
    expect((await generateMetadata()).title).toBe('Compte suspendu');
  });

  it('in English, with the seller address from SELLER_CONTACT_EMAIL', async () => {
    vi.stubEnv('SELLER_CONTACT_EMAIL', 'ventes@quart.tn');
    m.viewer = viewer({ locale: 'en' });
    const page = await html();
    expect(page).toContain('Account suspended');
    expect(page).toContain(
      'Your company&#x27;s account is suspended. For any question, write to <a href="mailto:ventes@quart.tn">ventes@quart.tn</a>.',
    );
    expect(page).toContain('Time tracking is stopped on every device. Hours already tracked are kept.');
    expect(page).toContain('Log out');
  });

  it('sends anyone else away: an active or read-only viewer to /today, nobody to /login', async () => {
    for (const companyStatus of ['active', 'read_only'] as const) {
      m.viewer = viewer({ companyStatus });
      await expect(SuspendedPage()).rejects.toMatchObject({ redirectedTo: '/today' });
    }
    m.viewer = null;
    await expect(SuspendedPage()).rejects.toMatchObject({ redirectedTo: '/login' });
  });
});
