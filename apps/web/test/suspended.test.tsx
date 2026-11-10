/**
 * A suspended company's members sign in only to a page that says so (spec §5.3 and §5.3a). Every
 * customer page and server action goes through `requireWebViewer()`, which sends them to
 * `/suspended`; the page itself reads the viewer with `getWebViewer()`, so it never loops.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Viewer } from '@/server/auth/viewer';
import type { Db } from '@/server/db/client';

const m = vi.hoisted(() => ({ viewer: null as Viewer | null }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => ({ value: 'a-web-session-token' }) }),
  headers: async () => new Headers(),
}));
vi.mock('@/server/auth/viewer', () => ({ viewerFromToken: async () => m.viewer }));
vi.mock('@/app/(app)/data', () => ({ getCompanyName: async () => 'Oasis Retail' }));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect to ${url}`), { redirectedTo: url });
  },
}));

import SuspendedPage, { generateMetadata } from '@/app/(auth)/suspended/page';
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
  companyStatusChangedAt: new Date('2026-10-20T09:00:00Z'),
  ...over,
});

beforeEach(() => {
  // viewerFromToken is mocked: the database is never asked anything.
  setDbForTests({} as Db);
});
afterEach(() => {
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

const appDir = fileURLToPath(new URL('../src/app/(app)/', import.meta.url));

function actionModules(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return actionModules(path);
    return name === 'actions.ts' ? [path] : [];
  });
}

/** Whether `node` contains a call to one of `names`, as code (comments and strings don't count). */
function calls(node: ts.Node, names: readonly string[]): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && names.includes(n.expression.text)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

const parse = (path: string) =>
  ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const exported = (s: ts.Statement) =>
  ts.canHaveModifiers(s) && (ts.getModifiers(s) ?? []).some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);

describe('the suspended rule covers server actions called directly', () => {
  it('every customer server action module calls requireWebViewer', () => {
    // A server action can be posted to without opening its page, so the layout's check doesn't
    // cover it. Each one must ask for the viewer itself: requireWebViewer(), or runAction(),
    // which starts with it (checked below).
    const modules = actionModules(appDir);
    expect(modules.map((p) => p.slice(appDir.length).replaceAll('\\', '/')).sort()).toEqual([
      'projects/actions.ts',
      'settings/actions.ts',
      'team/actions.ts',
    ]);
    let actions = 0;
    for (const path of modules) {
      const file = parse(path);
      for (const s of file.statements.filter(exported)) {
        if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) continue;
        // Anything else exported from a 'use server' module is an action: it must be a plain
        // async function declaration, so this scan can see its body.
        expect(ts.isFunctionDeclaration(s), `${path}: ${s.getText().slice(0, 60)}`).toBe(true);
        const fn = s as ts.FunctionDeclaration;
        const name = `${path}: ${fn.name?.text}`;
        expect((ts.getModifiers(fn) ?? []).some((mod) => mod.kind === ts.SyntaxKind.AsyncKeyword), name).toBe(true);
        expect(fn.body && calls(fn.body, ['requireWebViewer', 'runAction']), name).toBe(true);
        actions++;
      }
    }
    // team 6, projects 4, settings 1: the scan saw them all
    expect(actions).toBeGreaterThanOrEqual(11);
  });

  it('runAction asks for the viewer first, before it runs anything', () => {
    const file = parse(join(appDir, 'action.ts'));
    const run = file.statements.find(
      (s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === 'runAction',
    );
    const first = run?.body?.statements[0];
    expect(first && calls(first, ['requireWebViewer'])).toBe(true);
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
