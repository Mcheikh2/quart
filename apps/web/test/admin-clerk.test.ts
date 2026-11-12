/**
 * The seller on Clerk (Plan 3C Task 4; spec §5.3). `requireAdmin()` admits only a
 * Quart super-admin with no membership, whose Clerk account has the authenticator, and whose
 * session passed a second factor in the last 12 hours. Everyone else is sent on: a seller without
 * the authenticator to its setup, a seller whose second factor is missing or stale to the code
 * step (Clerk's reverification), anyone else to the seller's log-in. A seller never opens the
 * customers' pages. Also here: the `admin.signin` record, the seller pages' routing, the cached
 * Clerk user dropped once the authenticator is on, and `superadmin:grant`.
 */
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => {}, delete: () => {} }),
  headers: async () => new Headers({ 'accept-language': 'fr-FR', host: 'localhost:3200' }),
}));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect to ${url}`), { redirectedTo: url });
  },
  useRouter: () => ({ push: () => {}, replace: () => {} }),
}));
// the client screens import Clerk's hooks; nothing here renders them live
vi.mock('@clerk/nextjs', () => ({ useClerk: vi.fn(), useSignIn: vi.fn(), useSignUp: vi.fn() }));

import AppLayout from '@/app/(app)/layout';
import LoginPage from '@/app/(auth)/login/page';
import AdminHomePage from '@/app/admin/page';
import AdminLoginPage from '@/app/admin/login/page';
import { totpEnabledAction } from '@/app/admin/setup/actions';
import AdminSetupPage from '@/app/admin/setup/page';
import AdminVerifyPage from '@/app/admin/verify/page';
import { getAdmin, requireAdmin } from '@/server/admin/require-admin';
import { setClerkForTests } from '@/server/auth/clerk';
import { createFakeClerk, type FakeClerk } from '@/server/auth/clerk-fake';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { auditLog, users } from '@/server/db/schema';
import { getWebViewer, requireWebViewer } from '@/server/web-session';
import { superadminGrant, type GrantIo } from '../scripts/superadmin-grant';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';

const NOW = new Date('2026-11-12T13:32:00Z');
const MIN = 60_000;

let db: Db;
let clerk: FakeClerk;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  db = await createTestDb();
  setDbForTests(db);
  clerk = createFakeClerk();
  setClerkForTests(clerk);
});
afterEach(async () => {
  setClerkForTests(null);
  resetDbForTests();
  vi.useRealTimers();
  await closeDb(db);
});

/** Where a call was sent instead of returning, or 'returned'. */
async function sentTo(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return 'returned';
  } catch (err) {
    const to = (err as { redirectedTo?: string }).redirectedTo;
    if (!to) throw err;
    return to;
  }
}

/** A seller: a super-admin with no membership, linked to the Clerk account `clerkUserId`. */
async function seller(clerkUserId = 'user_yassine', opts: { totp?: boolean; email?: string } = {}) {
  const email = opts.email ?? 'yassine@quart.app';
  const user = await insertUser(db, { clerkUserId, email, name: 'Yassine Amri', isSuperAdmin: true });
  clerk.addUser({ id: clerkUserId, email, name: 'Yassine Amri', totpEnabled: opts.totp ?? true });
  return user;
}

async function customer(clerkUserId = 'user_sami') {
  const company = await insertCompany(db, { name: 'Medina Digital' });
  const user = await insertUser(db, { clerkUserId, email: 'sami@medinadigital.tn', name: 'Sami Ferchichi' });
  await insertMembership(db, company.id, user.id, 'owner');
  clerk.addUser({ id: clerkUserId, email: 'sami@medinadigital.tn', totpEnabled: true });
  return { company, user };
}

const signIns = () => db.select().from(auditLog).where(eq(auditLog.action, 'admin.signin'));

/* ---------- who is let in ---------- */

describe('requireAdmin', () => {
  it('a seller with TOTP and a fresh second factor is admitted', async () => {
    const user = await seller();
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 3 });
    const admin = await requireAdmin();
    expect(admin).toEqual({
      userId: user.id,
      name: 'Yassine Amri',
      email: 'yassine@quart.app',
      secondFactorAt: new Date(NOW.getTime() - 3 * MIN),
    });
    expect(await getAdmin()).toEqual(admin);
    // the boundary: 12 hours exactly still counts
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 12 * 60 });
    expect(await sentTo(requireAdmin)).toBe('returned');
  });

  it('a seller with no TOTP goes to setup; one with a second factor older than 12 h goes to verify', async () => {
    await seller('user_sonia', { totp: false, email: 'sonia@quart.app' });
    clerk.signIn('user_sonia');
    expect(await sentTo(requireAdmin)).toBe('/admin/setup');
    expect(await getAdmin()).toBeNull();

    await seller('user_yassine');
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 12 * 60 + 1 });
    expect(await sentTo(requireAdmin)).toBe('/admin/verify');
    expect(await getAdmin()).toBeNull();
    // a session that never passed its second factor (the password only) is stale too
    clerk.signIn('user_yassine');
    expect(await sentTo(requireAdmin)).toBe('/admin/verify');
    expect(await signIns()).toEqual([]);
  });

  it('a customer, a user with a membership and the super-admin flag, or no session go to /admin/login', async () => {
    const { company } = await customer();
    const flagged = await insertUser(db, { clerkUserId: 'user_flagged', email: 'flagged@medinadigital.tn', isSuperAdmin: true });
    await insertMembership(db, company.id, flagged.id, 'employee');
    clerk.addUser({ id: 'user_flagged', email: 'flagged@medinadigital.tn', totpEnabled: true });
    // a deactivated membership is still a membership
    const former = await insertUser(db, { clerkUserId: 'user_former', email: 'former@medinadigital.tn', isSuperAdmin: true });
    await insertMembership(db, company.id, former.id, 'employee', 'deactivated');
    clerk.addUser({ id: 'user_former', email: 'former@medinadigital.tn', totpEnabled: true });
    clerk.addUser({ id: 'user_stranger', email: 'stranger@example.com', totpEnabled: true });

    const cases: Array<[string, () => unknown]> = [
      ['a customer with an authenticator and a fresh code', () => clerk.signIn('user_sami', { secondFactorAgeMinutes: 1 })],
      ['a super-admin flag on a member', () => clerk.signIn('user_flagged', { secondFactorAgeMinutes: 1 })],
      ['a super-admin flag on a deactivated member', () => clerk.signIn('user_former', { secondFactorAgeMinutes: 1 })],
      ['a Clerk account Quart does not know', () => clerk.signIn('user_stranger', { secondFactorAgeMinutes: 1 })],
      ['no session', () => clerk.signOut()],
    ];
    for (const [who, enter] of cases) {
      await enter();
      expect(await sentTo(requireAdmin), who).toBe('/admin/login');
      expect(await getAdmin(), who).toBeNull();
    }
    // a seller Clerk no longer knows is no seller either
    await insertUser(db, { clerkUserId: 'user_gone', email: 'gone@quart.app', isSuperAdmin: true });
    clerk.signIn('user_gone', { secondFactorAgeMinutes: 1 });
    expect(await sentTo(requireAdmin)).toBe('/admin/login');
    expect(await signIns()).toEqual([]);
  });

  it('a seller at /today is refused', async () => {
    await seller();
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 1 });
    expect(await getWebViewer()).toBeNull();
    expect(await sentTo(requireWebViewer)).toBe('/login');
    // the customers' shell (Today and every dashboard page) sends the seller to the log-in…
    expect(await sentTo(() => AppLayout({ children: null }))).toBe('/login');
    // …which sends a signed-in seller to the seller area
    expect(await sentTo(() => LoginPage({ searchParams: Promise.resolve({}) }))).toBe('/admin');
  });
});

/* ---------- the record of a seller's sign-in ---------- */

describe('the seller sign-in record', () => {
  it('admin.signin is written once per fresh second factor', async () => {
    const user = await seller();
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 0 });
    const factorAt = NOW;
    await requireAdmin();
    // the same second factor, seen again by later requests (Clerk's age is in whole minutes)
    for (const later of [20_000, 61_000, 5 * MIN, 11 * 60 * MIN]) {
      vi.setSystemTime(new Date(NOW.getTime() + later));
      await requireAdmin();
      await getAdmin();
    }
    // two requests at once still write one row
    await Promise.all([requireAdmin(), requireAdmin()]);
    let rows = await signIns();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: null,
      actorUserId: user.id,
      action: 'admin.signin',
      targetType: 'user',
      targetId: user.id,
      // no `method`: Clerk's token doesn't say which factor it was
      meta: null,
      createdAt: factorAt,
    });

    // 12 hours later the factor is stale: refused, nothing written
    vi.setSystemTime(new Date(NOW.getTime() + 12 * 60 * MIN + 2 * MIN));
    expect(await sentTo(requireAdmin)).toBe('/admin/verify');
    expect(await signIns()).toHaveLength(1);

    // the 12-hour code passed again: a new second factor, a second row
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 0 });
    await requireAdmin();
    await requireAdmin();
    rows = await signIns();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.createdAt.getTime()).sort()).toEqual([factorAt.getTime(), NOW.getTime() + 12 * 60 * MIN + 2 * MIN]);
    // nothing else about sign-ins goes to the journal
    expect((await db.select().from(auditLog)).map((r) => r.action)).toEqual(['admin.signin', 'admin.signin']);
  });
});

/* ---------- the seller pages ---------- */

describe('the seller pages', () => {
  const pages = {
    login: () => AdminLoginPage(),
    setup: () => AdminSetupPage(),
    verify: () => AdminVerifyPage(),
    home: () => AdminHomePage(),
  };

  async function routes(): Promise<Record<keyof typeof pages, string>> {
    const out = {} as Record<keyof typeof pages, string>;
    for (const [name, page] of Object.entries(pages) as Array<[keyof typeof pages, () => Promise<unknown>]>) out[name] = await sentTo(page);
    return out;
  }

  it('each page opens only for where the session stands, and sends the others on', async () => {
    await seller();
    await seller('user_sonia', { totp: false, email: 'sonia@quart.app' });
    await customer();

    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 2 });
    expect(await routes()).toEqual({ login: '/admin', setup: '/admin', verify: '/admin', home: 'returned' });

    clerk.signIn('user_sonia');
    expect(await routes()).toEqual({ login: '/admin/setup', setup: 'returned', verify: '/admin/setup', home: '/admin/setup' });

    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 13 * 60 });
    expect(await routes()).toEqual({ login: '/admin/verify', setup: '/admin/verify', verify: 'returned', home: '/admin/verify' });

    clerk.signIn('user_sami', { secondFactorAgeMinutes: 1 });
    expect(await routes()).toEqual({ login: 'returned', setup: '/admin/login', verify: '/admin/login', home: '/admin/login' });

    await clerk.signOut();
    expect(await routes()).toEqual({ login: 'returned', setup: '/admin/login', verify: '/admin/login', home: '/admin/login' });
  });

  it('draw the approved sheets: the log-in, the setup, and the code step for the seller', async () => {
    const html = async (page: () => Promise<unknown>) => renderToStaticMarkup((await page()) as React.ReactElement);
    let page = await html(pages.login);
    expect(page).toContain('Espace vendeur');
    expect(page).toContain('Vendeur');
    expect(page).toContain('href="/login"');

    await seller('user_sonia', { totp: false, email: 'sonia@quart.app' });
    clerk.signIn('user_sonia');
    page = await html(pages.setup);
    expect(page).toContain('Vendeur');

    await seller();
    clerk.signIn('user_yassine', { secondFactorAgeMinutes: 13 * 60 });
    page = await html(pages.verify);
    expect(page).toContain('Code de vérification');
    expect(page).toContain('pour yassine@quart.app.');
  });
});

/* ---------- the authenticator, set up ---------- */

describe('the authenticator setup', () => {
  it("drops Clerk's cached answer once the authenticator is on, so the new seller is let in at once", async () => {
    await seller('user_sonia', { totp: false, email: 'sonia@quart.app' });
    clerk.signIn('user_sonia');
    expect(await sentTo(requireAdmin)).toBe('/admin/setup');
    // Clerk turns the authenticator on (verifyTOTP) and the session passes its second factor
    clerk.updateUser('user_sonia', { totpEnabled: true });
    clerk.signIn('user_sonia', { secondFactorAgeMinutes: 0 });
    // within the minute, Quart still has Clerk's earlier answer…
    expect(await sentTo(requireAdmin)).toBe('/admin/setup');
    // …until the setup says it is done
    await totpEnabledAction();
    expect(await sentTo(requireAdmin)).toBe('returned');
  });

  it('when the setup could not say so, the setup page asks Clerk afresh: the cache never holds a seller there', async () => {
    await seller('user_sonia', { totp: false, email: 'sonia@quart.app' });
    clerk.signIn('user_sonia');
    expect(await sentTo(requireAdmin)).toBe('/admin/setup');
    clerk.updateUser('user_sonia', { totpEnabled: true });
    clerk.signIn('user_sonia', { secondFactorAgeMinutes: 0 });
    // totpEnabledAction never reached the server: /admin still has the minute-old answer…
    expect(await sentTo(requireAdmin)).toBe('/admin/setup');
    // …but the setup page asks Clerk again and sends the seller on, and /admin then lets them in
    expect(await sentTo(() => AdminSetupPage())).toBe('/admin');
    expect(await sentTo(requireAdmin)).toBe('returned');
  });

  it('the step that says so writes nothing and needs nobody in particular', async () => {
    await expect(totpEnabledAction()).resolves.toBeUndefined();
    await customer();
    clerk.signIn('user_sami');
    await expect(totpEnabledAction()).resolves.toBeUndefined();
    expect(await db.select().from(auditLog)).toEqual([]);
  });
});

/* ---------- superadmin:grant ---------- */

describe('superadmin:grant', () => {
  function io(over: Partial<GrantIo> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const asked: string[] = [];
    const answers = ['seller-password-1', 'seller-password-1'];
    const value: GrantIo = {
      interactive: true,
      askHidden: async (prompt) => {
        asked.push(prompt);
        return answers.shift() ?? '';
      },
      out: (line) => void out.push(line),
      err: (line) => void err.push(line),
      db: async () => db,
      clerk: () => clerk,
      ...over,
    };
    return { io: value, out, err, asked, answers };
  }

  it("superadmin:grant refuses non-TTY and an existing member's email", async () => {
    // piped or scripted: refused before anything is read or asked
    const piped = io({ interactive: false, db: vi.fn(), clerk: vi.fn() });
    expect(await superadminGrant(['--email', 'new.seller@quart.app'], piped.io)).not.toBe(0);
    expect(piped.err.join('\n')).toMatch(/terminal/i);
    expect(piped.io.db).not.toHaveBeenCalled();
    expect(piped.io.clerk).not.toHaveBeenCalled();
    expect(piped.asked).toEqual([]);

    // someone in a company is never made a seller (a seller has no membership)
    const { user } = await customer();
    const member = io();
    expect(await superadminGrant(['--email', 'Sami@MedinaDigital.tn'], member.io)).not.toBe(0);
    expect(member.err.join('\n')).toMatch(/member/i);
    expect(member.asked).toEqual([]);
    expect(clerk.calls).not.toContain('createUser');
    const [row] = await db.select().from(users).where(eq(users.id, user.id));
    expect(row!.isSuperAdmin).toBe(false);
    expect(await db.select().from(auditLog)).toEqual([]);

    // and the usage is said when the address is missing
    const bare = io();
    expect(await superadminGrant([], bare.io)).not.toBe(0);
    expect(bare.err.join('\n')).toMatch(/--email/);
  });

  it('creates the Clerk user when missing (its password asked twice, hidden), links it and sets the flag', async () => {
    const run = io();
    expect(await superadminGrant(['--email', ' New.Seller@Quart.app ', '--name', 'Nadia Ben Salah'], run.io)).toBe(0);
    expect(run.asked).toHaveLength(2);
    const created = [...clerk.users.values()].find((u) => u.primaryEmail === 'new.seller@quart.app')!;
    expect(created).toMatchObject({ name: 'Nadia Ben Salah', password: 'seller-password-1', totpEnabled: false });
    const [row] = await db.select().from(users).where(eq(users.email, 'new.seller@quart.app'));
    expect(row).toMatchObject({ clerkUserId: created.id, isSuperAdmin: true, name: 'Nadia Ben Salah' });
    expect(run.out.join('\n')).toMatch(/sign in now.*set up the authenticator/i);
    expect(await db.select().from(auditLog)).toEqual([
      expect.objectContaining({ action: 'admin.account_granted', actorUserId: null, targetId: row!.id, companyId: null }),
    ]);

    // signed in with the password only, the new seller is sent to the authenticator's setup
    clerk.signIn(created.id);
    expect(await sentTo(requireAdmin)).toBe('/admin/setup');
  });

  it('two different passwords create nothing', async () => {
    const run = io();
    run.answers.splice(0, 2, 'seller-password-1', 'seller-password-2');
    expect(await superadminGrant(['--email', 'new.seller@quart.app'], run.io)).not.toBe(0);
    expect(clerk.calls).not.toContain('createUser');
    expect(await db.select().from(users)).toEqual([]);
  });

  it('links an existing Clerk account, and an existing Quart user, without asking for a password', async () => {
    clerk.addUser({ id: 'user_clerk_nadia', email: 'nadia@quart.app', name: 'Nadia B.' });
    const existing = await insertUser(db, { email: 'nadia@quart.app', name: 'Nadia Ben Salah' });
    const run = io();
    expect(await superadminGrant(['--email', 'nadia@quart.app'], run.io)).toBe(0);
    expect(run.asked).toEqual([]);
    expect(clerk.calls).not.toContain('createUser');
    const [row] = await db.select().from(users).where(eq(users.id, existing.id));
    expect(row).toMatchObject({ clerkUserId: 'user_clerk_nadia', isSuperAdmin: true, name: 'Nadia Ben Salah' });
    // run again: nothing changes, nothing more is written
    expect(await superadminGrant(['--email', 'nadia@quart.app'], io().io)).toBe(0);
    expect(await db.select().from(auditLog)).toHaveLength(1);
  });

  it('refuses a Clerk account already linked to another Quart user, and an unverified one', async () => {
    clerk.addUser({ id: 'user_shared', email: 'shared@quart.app' });
    await insertUser(db, { clerkUserId: 'user_shared', email: 'old-address@quart.app' });
    const linked = io();
    expect(await superadminGrant(['--email', 'shared@quart.app'], linked.io)).not.toBe(0);
    expect(linked.err.join('\n')).toMatch(/another/i);

    clerk.addUser({ id: 'user_unverified', email: 'unverified@quart.app', emailVerified: false });
    const unverified = io();
    expect(await superadminGrant(['--email', 'unverified@quart.app'], unverified.io)).not.toBe(0);
    expect(unverified.err.join('\n')).toMatch(/verified/i);
    expect((await db.select().from(users)).filter((u) => u.isSuperAdmin)).toEqual([]);
  });
});
