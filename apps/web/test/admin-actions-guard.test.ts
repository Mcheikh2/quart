/**
 * Server actions under /admin can be posted to directly, without opening their page, so the
 * pages' checks don't cover them. Every admin action asks `requireAdmin()` first; the three
 * sign-in steps (login, setup, verify) check the challenge token instead. This file scans for
 * every server action by its 'use server' directive, then calls each admin action as a stranger,
 * a customer, a half-signed-in seller and an expired seller, and expects a redirect to
 * /admin/login with nothing written. It grows by itself as Tasks 11–13 add actions.
 */
import { eq } from 'drizzle-orm';
import { Secret, TOTP } from 'otpauth';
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
import { createSuperAdmin } from '@/server/admin/accounts';
import { adminPasswordStep, adminSetupConfirm, adminSetupStart } from '@/server/admin/auth';
import { ADMIN_COOKIE, clearAdminCookie, requireAdmin, setAdminCookie } from '@/server/admin/session';
import { createSession } from '@/server/auth/sessions';
import { signUpCompany } from '@/server/companies';
import { resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { sessions } from '@/server/db/schema';
import { SESSION_COOKIE } from '@/server/errors';
import { recordingDb } from './helpers/recording-db';
import { exportedActions, guardIsFirst, inlineServerActions, serverActionModules } from './helpers/server-actions';

const HOUR = 3_600_000;
const PASSWORD = 'seller-password-1';
const SIGN_IN_STEPS = ['app/admin/login/', 'app/admin/setup/', 'app/admin/verify/'];

const isWrite = (q: string) => /^(insert|update|delete|alter|create|drop|truncate)\b/i.test(q);
const codeAt = (secret: string, when: Date) =>
  TOTP.generate({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30, timestamp: when.getTime() });

let rec: Awaited<ReturnType<typeof recordingDb>>;
let db: Db;
beforeEach(async () => {
  rec = await recordingDb();
  db = rec.db;
  setDbForTests(db);
  jar.values = new Map();
  jar.sets.length = 0;
});
afterEach(async () => {
  resetDbForTests();
  vi.unstubAllEnvs();
  await rec.close();
});

/** A seller who set up two-step sign-in at `when`, and the session that gave them. */
async function verifiedSeller(email: string, when: Date) {
  await createSuperAdmin(db, { email, name: 'Yassine Amri', password: PASSWORD });
  const step = await adminPasswordStep(db, { email, password: PASSWORD, now: when });
  if (!step.ok) throw new Error('password step failed');
  const { secret } = await adminSetupStart(db, step.token, when);
  const done = await adminSetupConfirm(db, step.token, codeAt(secret, when), when);
  if (!done.ok) throw new Error('setup failed');
  return { token: done.token, secret };
}

/** The cookie jars an outsider can come with. */
async function strangers(): Promise<Array<[string, Array<[string, string]>]>> {
  const now = new Date();
  const { userId } = await signUpCompany(db, {
    companyName: 'Medina Digital', ownerName: 'Sami Ferchichi', email: 'sami@medinadigital.tn',
    password: 'owner-password-1', locale: 'fr', timezone: 'Africa/Tunis', now,
  });
  const web = (await createSession(db, userId, { kind: 'web', now })).token;
  const device = (await createSession(db, userId, { kind: 'device', now })).token;
  await createSuperAdmin(db, { email: 'sonia@quart.app', name: 'Sonia Ben Salem', password: PASSWORD });
  const pending = await adminPasswordStep(db, { email: 'sonia@quart.app', password: PASSWORD, now });
  if (!pending.ok) throw new Error('password step failed');
  const expired = await verifiedSeller('yassine@quart.app', new Date(now.getTime() - 13 * HOUR));
  return [
    ['no cookie', []],
    ['a customer web session', [[SESSION_COOKIE, web], [ADMIN_COOKIE, web]]],
    ['a customer device token', [[ADMIN_COOKIE, device]]],
    ['a pending admin challenge (password only)', [[ADMIN_COOKIE, pending.token]]],
    ['an expired admin session', [[ADMIN_COOKIE, expired.token]]],
    ['an admin token in the customer cookie', [[SESSION_COOKIE, expired.token]]],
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
        for (const [who, cookies] of cases) {
          jar.values = new Map(cookies);
          jar.sets.length = 0;
          rec.log.length = 0;
          const form = new FormData();
          form.set('companyId', '00000000-0000-4000-8000-000000000000');
          await expect(exports[name]!({}, form), `${mod.rel} ${name} as ${who}`).rejects.toMatchObject({
            redirectedTo: '/admin/login',
          });
          expect(rec.log.filter(isWrite), `${mod.rel} ${name} as ${who}`).toEqual([]);
          expect(jar.sets, `${mod.rel} ${name} as ${who}`).toEqual([]);
          calls++;
        }
      }
    }
    expect(calls).toBeGreaterThanOrEqual(cases.length);
  });

  it('a signed-in seller passes the guard (the check above is not vacuous)', async () => {
    const { token } = await verifiedSeller('yassine@quart.app', new Date());
    jar.values = new Map([[ADMIN_COOKIE, token]]);
    expect(await requireAdmin()).toMatchObject({ email: 'yassine@quart.app', name: 'Yassine Amri' });
  });

  it('signing out ends the session and clears the cookie', async () => {
    const { signOutAction } = await import('@/app/admin/actions');
    const { token } = await verifiedSeller('yassine@quart.app', new Date());
    jar.values = new Map([[ADMIN_COOKIE, token]]);
    await expect(signOutAction()).rejects.toMatchObject({ redirectedTo: '/admin/login' });
    expect(await db.select().from(sessions).where(eq(sessions.kind, 'admin'))).toEqual([]);
    expect(jar.sets).toMatchObject([{ name: ADMIN_COOKIE, value: '', options: { path: '/admin', maxAge: 0 } }]);
  });
});

/* ---------- the cookie ---------- */

describe('the admin cookie', () => {
  it('is httpOnly, sameSite strict, scoped to /admin, and secure in production', async () => {
    const expires = new Date('2026-11-13T01:32:00Z');
    await setAdminCookie('tok', expires);
    expect(jar.sets.at(-1)).toEqual({
      name: 'quart_admin',
      value: 'tok',
      options: { httpOnly: true, sameSite: 'strict', secure: false, path: '/admin', expires },
    });
    vi.stubEnv('NODE_ENV', 'production');
    await setAdminCookie('tok', expires);
    expect(jar.sets.at(-1)!.options).toMatchObject({ secure: true, httpOnly: true, sameSite: 'strict', path: '/admin' });
    // cleared on the same path, or the browser would keep it
    await clearAdminCookie();
    expect(jar.sets.at(-1)).toEqual({
      name: 'quart_admin',
      value: '',
      options: { httpOnly: true, sameSite: 'strict', secure: true, path: '/admin', maxAge: 0 },
    });
  });
});

describe('the seller pages', () => {
  it('refuse to be framed by another site', async () => {
    const { default: config } = await import('../next.config');
    const rules = await config.headers!();
    const admin = rules.find((r) => r.source === '/admin/:path*');
    expect(admin?.headers).toEqual(
      expect.arrayContaining([
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
      ]),
    );
  });
});

/* ---------- the sign-in steps check the challenge themselves ---------- */

describe('the sign-in steps', () => {
  const form = (entries: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(entries)) f.set(k, v);
    return f;
  };

  it('the password step sets a 10-minute challenge cookie and goes to setup; a wrong password sets nothing', async () => {
    await createSuperAdmin(db, { email: 'yassine@quart.app', name: 'Yassine Amri', password: PASSWORD });
    expect(await adminLoginAction({}, form({ email: 'yassine@quart.app', password: 'wrong-password-1' }))).toEqual({
      error: 'E-mail ou mot de passe incorrect.',
      values: { email: 'yassine@quart.app' },
    });
    expect(jar.sets).toEqual([]);

    const before = Date.now();
    await expect(adminLoginAction({}, form({ email: 'yassine@quart.app', password: PASSWORD }))).rejects.toMatchObject({
      redirectedTo: '/admin/setup',
    });
    const [set] = jar.sets;
    expect(set).toMatchObject({ name: 'quart_admin', options: { httpOnly: true, sameSite: 'strict', path: '/admin' } });
    const expires = (set!.options.expires as Date).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + 10 * 60_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
  });

  it('the lock message gives the time the address opens again', async () => {
    for (let i = 0; i < 5; i++) await adminLoginAction({}, form({ email: 'ghost@quart.app', password: 'x' }));
    const res = await adminLoginAction({}, form({ email: 'ghost@quart.app', password: 'x' }));
    expect(res).toMatchObject({ locked: true, values: { email: 'ghost@quart.app' } });
    expect(res.error).toMatch(/^Trop d'essais pour cette adresse\. La connexion est bloquée jusqu'à \d\d:\d\d\.$/);
  });

  it('setup and verify without a challenge go back to the login, writing nothing', async () => {
    const cases = await strangers();
    for (const [who, cookies] of cases) {
      jar.values = new Map(cookies);
      // a pending challenge for setup is legitimate; that case is the setup step's own business
      if (who.startsWith('a pending')) continue;
      for (const [name, run] of [
        ['setup', () => confirmSetupAction({}, form({ code: '123456' }))],
        ['verify', () => verifyAction({}, form({ code: '123456', method: 'totp' }))],
      ] as const) {
        rec.log.length = 0;
        jar.sets.length = 0;
        await expect(run(), `${name} as ${who}`).rejects.toMatchObject({ redirectedTo: '/admin/login' });
        expect(rec.log.filter(isWrite), `${name} as ${who}`).toEqual([]);
      }
    }
  });

  it("cancelling a challenge never ends a customer's session", async () => {
    const now = new Date();
    const { userId } = await signUpCompany(db, {
      companyName: 'Medina Digital', ownerName: 'Sami Ferchichi', email: 'sami@medinadigital.tn',
      password: 'owner-password-1', locale: 'fr', timezone: 'Africa/Tunis', now,
    });
    const web = (await createSession(db, userId, { kind: 'web', now })).token;
    jar.values = new Map([[ADMIN_COOKIE, web]]);
    await expect(cancelChallengeAction()).rejects.toMatchObject({ redirectedTo: '/admin/login' });
    expect(await db.select().from(sessions).where(eq(sessions.userId, userId))).toHaveLength(1);
  });

  it('a wrong code at verify keeps the digits and says so; the right one opens a 12-hour session', async () => {
    const { secret } = await verifiedSeller('yassine@quart.app', new Date(Date.now() - 2 * 60_000));
    const step = await adminPasswordStep(db, { email: 'yassine@quart.app', password: PASSWORD, now: new Date() });
    if (!step.ok) throw new Error('password step failed');
    jar.values = new Map([[ADMIN_COOKIE, step.token]]);
    expect(await verifyAction({}, form({ code: '000 000', method: 'totp' }))).toEqual({
      error: 'Code incorrect. Entrez le code affiché en ce moment.',
      mode: 'totp',
      values: { code: '000 000' },
    });
    expect(jar.sets).toEqual([]);
    await expect(verifyAction({}, form({ code: codeAt(secret, new Date()), method: 'totp' }))).rejects.toMatchObject({
      redirectedTo: '/admin',
    });
    const [set] = jar.sets;
    expect(set).toMatchObject({ name: 'quart_admin', options: { httpOnly: true, sameSite: 'strict', path: '/admin' } });
    expect(set!.value).not.toBe(step.token);
    expect((set!.options.expires as Date).getTime()).toBeGreaterThan(Date.now() + 11.9 * HOUR);
  });
});
