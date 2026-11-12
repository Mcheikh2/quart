/**
 * Server actions under /admin can be posted to directly, without opening their page, so the
 * pages' checks don't cover them. Every admin action asks `requireAdmin()` first; the three
 * sign-in steps (login, setup, verify) are Clerk's flows (Plan 3C Task 4) and, until then, write
 * nothing. This file scans for every server action by its 'use server' directive, then calls each
 * admin action as a stranger, a customer, a seller short of a fresh second factor, and a flagged
 * member, and expects a redirect to /admin/login with nothing written. It grows by itself as Tasks
 * 11–13 add actions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const jar = vi.hoisted(() => ({
  values: new Map<string, string>(),
  sets: [] as Array<{ name: string; value: string; options: Record<string, unknown> }>,
}));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      jar.sets.push({ name, value, options });
    },
    delete: (arg: string | { name: string }) => {
      jar.sets.push({ name: typeof arg === 'string' ? arg : arg.name, value: '', options: { deleted: true } });
    },
  }),
  headers: async () => new Headers({ 'accept-language': 'fr-FR' }),
}));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect to ${url}`), { redirectedTo: url });
  },
}));

import { cancelChallengeAction, adminLoginAction } from '@/app/admin/login/actions';
import { confirmSetupAction } from '@/app/admin/setup/actions';
import { verifyAction } from '@/app/admin/verify/actions';
import { requireAdmin } from '@/server/admin/require-admin';
import { setClerkForTests } from '@/server/auth/clerk';
import { createFakeClerk, type FakeClerk } from '@/server/auth/clerk-fake';
import { resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';
import { recordingDb } from './helpers/recording-db';
import { exportedActions, guardIsFirst, inlineServerActions, serverActionModules } from './helpers/server-actions';

const SIGN_IN_STEPS = ['app/admin/login/', 'app/admin/setup/', 'app/admin/verify/'];

const isWrite = (q: string) => /^(insert|update|delete|alter|create|drop|truncate)\b/i.test(q);

let rec: Awaited<ReturnType<typeof recordingDb>>;
let db: Db;
let clerk: FakeClerk;
beforeEach(async () => {
  rec = await recordingDb();
  db = rec.db;
  setDbForTests(db);
  clerk = createFakeClerk();
  setClerkForTests(clerk);
  jar.values = new Map();
  jar.sets.length = 0;
});
afterEach(async () => {
  setClerkForTests(null);
  resetDbForTests();
  vi.unstubAllEnvs();
  await rec.close();
});

/** A seller (a super-admin with no membership), linked to `clerkUserId`. */
async function seller(clerkUserId: string, email: string, opts: { totp?: boolean } = {}) {
  const user = await insertUser(db, { clerkUserId, email, name: 'Yassine Amri', isSuperAdmin: true });
  clerk.addUser({ id: clerkUserId, email, name: 'Yassine Amri', totpEnabled: opts.totp ?? true });
  return user;
}

/** The Clerk sessions an outsider can come with: each is signed in when `enter()` runs. */
async function strangers(): Promise<Array<[string, () => unknown]>> {
  const company = await insertCompany(db, { name: 'Medina Digital' });
  const owner = await insertUser(db, { clerkUserId: 'user_sami', email: 'sami@medinadigital.tn' });
  await insertMembership(db, company.id, owner.id, 'owner');
  clerk.addUser({ id: 'user_sami', email: 'sami@medinadigital.tn', totpEnabled: true });
  await seller('user_sonia', 'sonia@quart.app', { totp: false });
  await seller('user_yassine', 'yassine@quart.app');
  const flagged = await insertUser(db, { clerkUserId: 'user_flagged', email: 'flagged@medinadigital.tn', isSuperAdmin: true });
  await insertMembership(db, company.id, flagged.id, 'employee');
  clerk.addUser({ id: 'user_flagged', email: 'flagged@medinadigital.tn', totpEnabled: true });
  clerk.addUser({ id: 'user_unknown', email: 'unknown@example.com', totpEnabled: true });
  rec.log.length = 0;
  return [
    ['no session', () => clerk.signOut()],
    ['a customer with an authenticator and a fresh code', () => clerk.signIn('user_sami', { secondFactorAgeMinutes: 1 })],
    ['a seller without an authenticator', () => clerk.signIn('user_sonia', { secondFactorAgeMinutes: 1 })],
    ['a seller signed in with the password only', () => clerk.signIn('user_yassine')],
    ['a seller whose second factor is 13 hours old', () => clerk.signIn('user_yassine', { secondFactorAgeMinutes: 13 * 60 })],
    ['a super-admin flag on a member', () => clerk.signIn('user_flagged', { secondFactorAgeMinutes: 1 })],
    ['a Clerk account Quart does not know', () => clerk.signIn('user_unknown', { secondFactorAgeMinutes: 1 })],
  ];
}

/* ---------- the scan ---------- */

describe('server actions, found by their directive', () => {
  it("every 'use server' module is a customer, admin or sign-in one, and none is inline", () => {
    const rels = serverActionModules().map((m) => m.rel);
    const known = (rel: string) => rel.startsWith('app/(app)/') || rel.startsWith('app/admin/') || rel === 'app/(auth)/actions.ts';
    expect(rels.filter((rel) => !known(rel))).toEqual([]);
    expect(rels.filter((rel) => SIGN_IN_STEPS.some((p) => rel.startsWith(p))).sort()).toEqual([
      'app/admin/login/actions.ts',
      'app/admin/setup/actions.ts',
      'app/admin/verify/actions.ts',
    ]);
    // an inline 'use server' function would be an action no scan sees
    expect(inlineServerActions()).toEqual([]);
  });

  it('every admin action calls requireAdmin() as its first statement', () => {
    const modules = serverActionModules().filter(
      (m) => m.rel.startsWith('app/admin/') && !SIGN_IN_STEPS.some((p) => m.rel.startsWith(p)),
    );
    expect(modules.length).toBeGreaterThan(0);
    let count = 0;
    for (const mod of modules) {
      const { actions, problems } = exportedActions(mod);
      expect(problems).toEqual([]);
      for (const fn of actions) {
        expect(guardIsFirst(fn, ['requireAdmin']), `${mod.rel}: ${fn.name?.text}`).toBe(true);
        count++;
      }
    }
    expect(count).toBeGreaterThan(0);
  });
});

/* ---------- called directly ---------- */

describe('admin actions called directly', () => {
  it('every exported admin action rejects a non-admin caller', async () => {
    const cases = await strangers();
    const modules = serverActionModules().filter(
      (m) => m.rel.startsWith('app/admin/') && !SIGN_IN_STEPS.some((p) => m.rel.startsWith(p)),
    );
    let calls = 0;
    for (const mod of modules) {
      const exports = (await import(`@/${mod.rel.replace(/\.tsx?$/, '')}`)) as Record<string, (...args: unknown[]) => Promise<unknown>>;
      for (const fn of exportedActions(mod).actions) {
        const name = fn.name!.text;
        for (const [who, enter] of cases) {
          await enter();
          jar.sets.length = 0;
          rec.log.length = 0;
          clerk.calls.length = 0;
          const form = new FormData();
          form.set('companyId', '00000000-0000-4000-8000-000000000000');
          await expect(exports[name]!({}, form), `${mod.rel} ${name} as ${who}`).rejects.toMatchObject({
            redirectedTo: '/admin/login',
          });
          expect(rec.log.filter(isWrite), `${mod.rel} ${name} as ${who}`).toEqual([]);
          expect(jar.sets, `${mod.rel} ${name} as ${who}`).toEqual([]);
          expect(clerk.calls, `${mod.rel} ${name} as ${who}`).not.toContain('signOut');
          calls++;
        }
      }
    }
    expect(calls).toBeGreaterThanOrEqual(cases.length);
  });

  it('a seller with an authenticator and a second factor under 12 hours old passes (the check above is not vacuous)', async () => {
    const user = await seller('user_yassine', 'yassine@quart.app');
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 12 * 60 });
    const admin = await requireAdmin();
    expect(admin).toMatchObject({ userId: user.id, email: 'yassine@quart.app', name: 'Yassine Amri' });
    // let in until 12 hours after the factor, and no longer
    expect(Date.now() - admin.secondFactorAt.getTime()).toBeGreaterThanOrEqual(12 * 3_600_000 - 60_000);
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 12 * 60 + 1 });
    await expect(requireAdmin()).rejects.toMatchObject({ redirectedTo: '/admin/login' });
  });

  it('signing out ends the Clerk session', async () => {
    const { signOutAction } = await import('@/app/admin/actions');
    await seller('user_yassine', 'yassine@quart.app');
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 5 });
    await expect(signOutAction()).rejects.toMatchObject({ redirectedTo: '/admin/login' });
    expect(await clerk.currentUserId()).toBeNull();
  });
});

describe('the seller pages', () => {
  it('refuse to be framed by another site', async () => {
    const { default: config } = await import('../next.config');
    const rules = await config.headers!();
    const admin = rules.find((r) => r.source === '/admin/:path*');
    expect(admin?.headers).toEqual(expect.arrayContaining([{ key: 'X-Frame-Options', value: 'DENY' }]));
    // frame-ancestors 'none' is in the one Content-Security-Policy the request proxy sends
    expect(admin?.headers.some((h) => h.key.toLowerCase() === 'content-security-policy')).toBe(false);
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    const { default: proxy } = await import('@/proxy');
    const { NextRequest } = await import('next/server');
    for (const path of ['/admin', '/admin/login', '/admin/companies']) {
      const res = await proxy(new NextRequest(`http://127.0.0.1:3200${path}`, { headers: { host: '127.0.0.1:3200' } }), {} as never);
      expect(res?.headers.get('content-security-policy')).toMatch(/(^|; )frame-ancestors 'none'(;|$)/);
    }
  });
});

/* ---------- the sign-in steps, until Clerk's flows replace them (Plan 3C Task 4) ---------- */

describe('the sign-in steps', () => {
  const form = (entries: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(entries)) f.set(k, v);
    return f;
  };

  it('the password step checks nothing and writes nothing (Quart has no passwords)', async () => {
    await seller('user_yassine', 'yassine@quart.app');
    rec.log.length = 0;
    expect(await adminLoginAction({}, form({ email: 'yassine@quart.app', password: 'seller-password-1' }))).toEqual({
      error: "Une erreur s'est produite. Réessayez.",
      values: { email: 'yassine@quart.app' },
    });
    expect(rec.log.filter(isWrite)).toEqual([]);
    expect(jar.sets).toEqual([]);
  });

  it('setup and verify write nothing and go back to the login, whoever asks', async () => {
    const cases = await strangers();
    for (const [who, enter] of cases) {
      await enter();
      for (const [name, run] of [
        ['setup', () => confirmSetupAction()],
        ['verify', () => verifyAction()],
      ] as const) {
        rec.log.length = 0;
        jar.sets.length = 0;
        await expect(run(), `${name} as ${who}`).rejects.toMatchObject({ redirectedTo: '/admin/login' });
        expect(rec.log.filter(isWrite), `${name} as ${who}`).toEqual([]);
      }
    }
  });

  it("cancelling ends a seller's session, never a customer's", async () => {
    const company = await insertCompany(db);
    const owner = await insertUser(db, { clerkUserId: 'user_sami', email: 'sami@medinadigital.tn' });
    await insertMembership(db, company.id, owner.id, 'owner');
    clerk.signIn('user_sami');
    await expect(cancelChallengeAction()).rejects.toMatchObject({ redirectedTo: '/admin/login' });
    expect(await clerk.currentUserId()).toBe('user_sami');

    await seller('user_yassine', 'yassine@quart.app', { totp: false });
    clerk.signIn('user_yassine');
    await expect(cancelChallengeAction()).rejects.toMatchObject({ redirectedTo: '/admin/login' });
    expect(await clerk.currentUserId()).toBeNull();
  });
});
