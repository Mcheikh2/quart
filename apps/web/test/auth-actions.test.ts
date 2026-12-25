/**
 * The sign-in pages' server side on Clerk (Plan 3C Task 3): finishing a sign-up and accepting an
 * invitation for the signed-in Clerk user, and where a signed-in Clerk account is sent. The Clerk
 * side runs in the browser (clerk-flows.ts, tested in clerk-flows.dom.test.tsx); here the fake
 * Clerk stands in for it: a user it knows, signed in.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t, type MessageKey } from '@quart/shared';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ 'accept-language': 'fr-FR' }),
}));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect to ${url}`), { redirectedTo: url });
  },
}));

import {
  acceptInviteAction,
  acceptPendingInviteAction,
  completeSignupAction,
  logoutAction,
} from '@/app/(auth)/actions';
import FinishPage from '@/app/(auth)/finish/page';
import LoginPage from '@/app/(auth)/login/page';
import Home from '@/app/page';
import { acceptInviteFlow, completeSignupFlow } from '@/server/auth-flows';
import { setClerkForTests, type ClerkUserInfo } from '@/server/auth/clerk';
import { createFakeClerk, type FakeClerk } from '@/server/auth/clerk-fake';
import { viewerFromClerkUser } from '@/server/auth/viewer';
import { signUpCompany } from '@/server/companies';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { companies, invites, memberships, users } from '@/server/db/schema';
import { createInvite, previewInvite } from '@/server/invites';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';

const NOW = new Date('2026-11-12T13:32:00Z');
const DAY = 86_400_000;

function form(values: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
}

const companyForm = (over: Record<string, string> = {}) =>
  form({ companyName: 'Tabarka Design', ownerName: 'Lina Trabelsi', timezone: 'Africa/Tunis', locale: 'fr', ...over });

const info = (over: Partial<ClerkUserInfo> = {}): ClerkUserInfo => ({
  id: 'user_lina',
  primaryEmail: 'lina@tabarka-design.tn',
  emailVerified: true,
  name: '',
  totpEnabled: false,
  unsafeMetadata: {},
  ...over,
});

type AddUser = Parameters<FakeClerk['addUser']>[0];

/** What a redirect thrown by next/navigation's (mocked) `redirect` pointed at. */
async function redirectOf(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (err) {
    const to = (err as { redirectedTo?: string }).redirectedTo;
    if (to) return to;
    throw err;
  }
  throw new Error('expected a redirect');
}

describe('Clerk-backed sign-up, invites and routing', () => {
  let db: Db;
  let clerk: FakeClerk;
  let outbox: string;
  const fileOutbox = process.env.MAIL_OUTBOX_DIR;
  beforeEach(async () => {
    // the actions read the clock themselves: only Date is faked (PGlite keeps its timers)
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    db = await createTestDb();
    setDbForTests(db);
    clerk = createFakeClerk({ now: () => NOW });
    setClerkForTests(clerk);
    outbox = mkdtempSync(join(tmpdir(), 'quart-outbox-'));
    process.env.MAIL_OUTBOX_DIR = outbox;
  });
  afterEach(async () => {
    vi.useRealTimers();
    setClerkForTests(null);
    resetDbForTests();
    await closeDb(db);
    process.env.MAIL_OUTBOX_DIR = fileOutbox;
    rmSync(outbox, { recursive: true, force: true });
  });

  /** A Clerk user who signed up (and verified their address) and is signed in now. */
  function signedUp(over: Partial<AddUser> = {}) {
    const user = clerk.addUser({ id: 'user_lina', email: 'lina@tabarka-design.tn', ...over });
    clerk.signIn(user.id);
    return user;
  }

  async function owner() {
    await signUpCompany(db, {
      companyName: 'Medina Digital',
      ownerName: 'Sami Ferchichi',
      email: 'sami@medinadigital.tn',
      clerkUserId: 'user_sami',
      locale: 'fr',
      timezone: 'Africa/Tunis',
      now: NOW,
    });
    return (await viewerFromClerkUser(db, 'user_sami', NOW))!;
  }

  /* ---------- finishing a sign-up ---------- */

  describe('completeSignupAction', () => {
    it('sign-up: form → email code → verified → company created once (twice-submitted is idempotent)', async () => {
      signedUp();
      expect(await redirectOf(() => completeSignupAction({}, companyForm()))).toBe('/today');
      // a second submit (a double click, a retry after a slow network) creates nothing more
      expect(await redirectOf(() => completeSignupAction({}, companyForm({ companyName: 'Autre' })))).toBe('/today');
      expect((await db.select().from(companies)).map((c) => c.name)).toEqual(['Tabarka Design']);
      expect(await db.select().from(memberships)).toHaveLength(1);
      const viewer = await viewerFromClerkUser(db, 'user_lina', NOW);
      expect(viewer).toMatchObject({ name: 'Lina Trabelsi', role: 'owner', locale: 'fr', timezone: 'Africa/Tunis' });
    });

    it('two submits at once still make one company', async () => {
      signedUp();
      const results = await Promise.allSettled([
        completeSignupAction({}, companyForm()),
        completeSignupAction({}, companyForm()),
      ]);
      for (const r of results) {
        expect(r.status).toBe('rejected');
        expect((r as PromiseRejectedResult).reason).toMatchObject({ redirectedTo: '/today' });
      }
      expect(await db.select().from(companies)).toHaveLength(1);
      expect(await db.select().from(users)).toHaveLength(1);
    });

    it('takes the email from the verified Clerk user, never from the form', async () => {
      signedUp();
      await redirectOf(() => completeSignupAction({}, companyForm({ email: 'victim@example.com' })));
      const rows = await db.select().from(users);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ email: 'lina@tabarka-design.tn', clerkUserId: 'user_lina' });
      expect(await db.select().from(users).where(eq(users.email, 'victim@example.com'))).toEqual([]);
    });

    it('refuses a Clerk account whose address is not verified, and writes nothing', async () => {
      signedUp({ emailVerified: false });
      expect(await completeSignupAction({}, companyForm())).toEqual({
        error: t('fr', 'auth.error.emailUnverified'),
        values: { companyName: 'Tabarka Design', ownerName: 'Lina Trabelsi', timezone: 'Africa/Tunis', locale: 'fr' },
      });
      expect(await db.select().from(companies)).toEqual([]);
    });

    it('signed out of Clerk: back to the log-in, nothing written', async () => {
      expect(await redirectOf(() => completeSignupAction({}, companyForm()))).toBe('/login');
      expect(await db.select().from(companies)).toEqual([]);
    });

    it('reports each invalid company field next to that field, in the request locale', async () => {
      const cases: [Record<string, string>, string, MessageKey][] = [
        [{ companyName: '  ' }, 'companyName', 'auth.error.companyName'],
        [{ ownerName: '' }, 'ownerName', 'auth.error.name'],
        [{ timezone: 'Mars/Base' }, 'timezone', 'auth.error.timezone'],
      ];
      for (const [over, field, key] of cases) {
        for (const locale of ['fr', 'en'] as const) {
          const res = await completeSignupFlow(db, companyForm(over), { locale, now: NOW, clerkUser: info() });
          expect(res).toEqual({ ok: false, field, error: t(locale, key) });
        }
      }
      expect(await db.select().from(companies)).toEqual([]);
    });

    it('an address another Quart account holds (a seller, never linked by address) is a message, not a 500', async () => {
      await insertUser(db, { email: 'lina@tabarka-design.tn', isSuperAdmin: true });
      const res = await completeSignupFlow(db, companyForm(), { locale: 'en', now: NOW, clerkUser: info() });
      expect(res).toEqual({ ok: false, error: t('en', 'auth.error.emailTaken') });
      expect(await db.select().from(companies)).toEqual([]);
    });

    it('a deactivated member gets the deactivated message, not a second company', async () => {
      const company = await insertCompany(db, { name: 'Medina Digital' });
      const u = await insertUser(db, { email: 'lina@tabarka-design.tn', clerkUserId: 'user_lina' });
      await insertMembership(db, company.id, u.id, 'employee', 'deactivated');
      const res = await completeSignupFlow(db, companyForm(), { locale: 'fr', now: NOW, clerkUser: info() });
      expect(res).toEqual({ ok: false, error: t('fr', 'auth.deactivated') });
      expect(await db.select().from(companies)).toHaveLength(1);
    });
  });

  /* ---------- accepting an invitation ---------- */

  describe('acceptInviteAction', () => {
    async function invited(email = 'rami.saidi@medinadigital.tn') {
      const viewer = await owner();
      return createInvite(db, viewer, { email, role: 'employee', now: NOW });
    }

    it('accepts for the signed-in Clerk user whose verified address is the invited one', async () => {
      const { token } = await invited();
      clerk.addUser({ id: 'user_rami', email: 'Rami.Saidi@medinadigital.tn' });
      clerk.signIn('user_rami');
      expect(await redirectOf(() => acceptInviteAction(token, {}, form({ name: 'Rami Saidi' })))).toBe('/today');
      expect(await viewerFromClerkUser(db, 'user_rami', NOW)).toMatchObject({ name: 'Rami Saidi', role: 'employee' });
      expect((await previewInvite(db, token, NOW)).state).toBe('used');
    });

    it('refuses an unverified address, another address, or an account already in a company, in words', async () => {
      const { token, inviteId } = await invited();
      const cases: Array<[AddUser & { id: string }, string]> = [
        [{ id: 'user_a', email: 'rami.saidi@medinadigital.tn', emailVerified: false }, t('fr', 'auth.error.emailUnverified')],
        [{ id: 'user_b', email: 'someone@else.tn' }, t('fr', 'auth.error.inviteWrongEmail', { email: 'rami.saidi@medinadigital.tn' })],
      ];
      for (const [user, error] of cases) {
        clerk.addUser(user);
        clerk.signIn(user.id);
        expect(await acceptInviteAction(token, {}, form({ name: 'Rami' }))).toEqual({ error, values: { name: 'Rami' } });
      }
      // already linked to a member of another company
      const other = await insertCompany(db, { name: 'Carthage Studio' });
      const linked = await insertUser(db, { email: 'old@carthage.tn', clerkUserId: 'user_c' });
      await insertMembership(db, other.id, linked.id);
      clerk.addUser({ id: 'user_c', email: 'rami.saidi@medinadigital.tn' });
      clerk.signIn('user_c');
      expect(await acceptInviteAction(token, {}, form({ name: 'Rami' }))).toEqual({
        error: t('fr', 'auth.error.alreadyMember'),
        values: { name: 'Rami' },
      });
      const [row] = await db.select().from(invites).where(eq(invites.id, inviteId));
      expect(row!.acceptedAt).toBeNull();
    });

    it('signed out of Clerk: back to the invitation, nothing written', async () => {
      const { token } = await invited();
      expect(await redirectOf(() => acceptInviteAction(token, {}, form({ name: 'Rami' })))).toBe(`/invite/${token}`);
      expect(await db.select().from(users).where(eq(users.email, 'rami.saidi@medinadigital.tn'))).toEqual([]);
    });

    it('maps expired, used, unknown and a missing name to translated messages', async () => {
      const { token } = await invited();
      const ctx = (locale: 'fr' | 'en', now = NOW) => ({
        locale,
        now,
        clerkUser: info({ id: 'user_rami', primaryEmail: 'rami.saidi@medinadigital.tn' }),
      });
      for (const locale of ['fr', 'en'] as const) {
        expect(await acceptInviteFlow(db, { token }, form({ name: 'Rami' }), ctx(locale, new Date(NOW.getTime() + 8 * DAY)))).toEqual({
          ok: false,
          error: t(locale, 'auth.error.inviteExpired'),
        });
      }
      expect(await acceptInviteFlow(db, { token: 'nope' }, form({ name: 'Rami' }), ctx('fr'))).toEqual({
        ok: false,
        error: t('fr', 'auth.error.inviteNotFound'),
      });
      expect(await acceptInviteFlow(db, { token }, form({ name: ' ' }), ctx('fr'))).toEqual({
        ok: false,
        field: 'name',
        error: t('fr', 'auth.error.name'),
      });
      expect((await acceptInviteFlow(db, { token }, form({ name: 'Rami' }), ctx('en'))).ok).toBe(true);
      expect(await acceptInviteFlow(db, { token }, form({ name: 'Rami' }), ctx('en'))).toEqual({
        ok: false,
        error: t('en', 'auth.error.inviteUsed'),
      });
    });

    it('acceptPendingInviteAction accepts the invite Quart finds for the account, never one the browser names', async () => {
      const { inviteId } = await invited();
      clerk.addUser({ id: 'user_rami', email: 'rami.saidi@medinadigital.tn' });
      clerk.signIn('user_rami');
      // a posted inviteId is ignored: the pending invite is the one for the verified address
      expect(
        await redirectOf(() => acceptPendingInviteAction({}, form({ name: 'Rami Saidi', inviteId: 'something-else' }))),
      ).toBe('/today');
      const [row] = await db.select().from(invites).where(eq(invites.id, inviteId));
      expect(row!.acceptedAt).not.toBeNull();

      // nobody invited: nothing to accept
      clerk.addUser({ id: 'user_x', email: 'x@nowhere.tn' });
      clerk.signIn('user_x');
      expect(await redirectOf(() => acceptPendingInviteAction({}, form({ name: 'X' })))).toBe('/finish');
    });
  });

  /* ---------- where a signed-in Clerk account goes ---------- */

  describe('routing after sign-in', () => {
    it('interrupted sign-up lands on /finish prefilled from unsafeMetadata', async () => {
      signedUp({
        unsafeMetadata: { companyName: 'Kélibia Nautique', ownerName: 'Youssef Hamdi', timezone: 'Africa/Tunis', locale: 'fr' },
      });
      expect(await redirectOf(() => Home())).toBe('/finish');
      expect(await redirectOf(() => LoginPage({ searchParams: Promise.resolve({}) }))).toBe('/finish');
      const markup = renderToStaticMarkup(await FinishPage());
      expect(markup).toContain(t('fr', 'auth.finish.title'));
      expect(markup).toContain(t('fr', 'auth.finish.ledeDraft').slice(0, 30).replaceAll("'", '&#x27;'));
      expect(markup).toMatch(/name="companyName"[^>]*value="Kélibia Nautique"|value="Kélibia Nautique"[^>]*name="companyName"/);
      expect(markup).toMatch(/name="ownerName"[^>]*value="Youssef Hamdi"|value="Youssef Hamdi"[^>]*name="ownerName"/);
      // the verified address, read-only, with "Vérifié"; no password is asked again
      expect(markup).toContain('lina@tabarka-design.tn');
      expect(markup).toContain(t('fr', 'auth.verify.verified'));
      expect(markup).not.toContain('type="password"');
      expect(markup).not.toContain('Ne créez rien');
    });

    it('an account with nothing to bring back gets the empty sheet and the note about invitations', async () => {
      signedUp();
      const markup = renderToStaticMarkup(await FinishPage());
      expect(markup).toContain('Ce compte n&#x27;est rattaché à aucune entreprise.');
      expect(markup).toContain('Ne créez rien');
    });

    it('a pending invitation for the verified address opens instead of a new company', async () => {
      const viewer = await owner();
      await createInvite(db, viewer, { email: 'lina@tabarka-design.tn', role: 'manager', now: NOW });
      signedUp({ unsafeMetadata: { companyName: 'Tabarka Design' } });
      const markup = renderToStaticMarkup(await FinishPage());
      expect(markup).toContain(t('fr', 'auth.invite.title'));
      expect(markup).toContain('Medina Digital');
      expect(markup).not.toContain(t('fr', 'auth.finish.title'));
    });

    it('a viewer goes to Today (a suspended one to /suspended), a seller to /admin, a stranger to the log-in', async () => {
      expect(await redirectOf(() => Home())).toBe('/login');
      await owner();
      clerk.signIn('user_sami');
      expect(await redirectOf(() => Home())).toBe('/today');
      expect(await redirectOf(() => FinishPage())).toBe('/today');
      await db.update(companies).set({ status: 'suspended' });
      expect(await redirectOf(() => Home())).toBe('/suspended');

      await insertUser(db, { email: 'yassine@quart.app', clerkUserId: 'user_yassine', isSuperAdmin: true });
      clerk.addUser({ id: 'user_yassine', email: 'yassine@quart.app' });
      clerk.signIn('user_yassine');
      expect(await redirectOf(() => Home())).toBe('/admin');
    });

    it('a deactivated member sees the deactivated message on the log-in page, with a way out', async () => {
      const company = await insertCompany(db, { name: 'Medina Digital' });
      const u = await insertUser(db, { email: 'lina@tabarka-design.tn', clerkUserId: 'user_lina' });
      await insertMembership(db, company.id, u.id, 'employee', 'deactivated');
      signedUp();
      expect(await redirectOf(() => Home())).toBe('/login');
      const markup = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
      expect(markup).toContain('Ce compte a été désactivé.');
      expect(markup).toContain(t('fr', 'shell.logout'));
    });
  });

  describe('logoutAction (the form without JS)', () => {
    it('ends the Clerk session and goes to the log-in', async () => {
      signedUp();
      expect(await redirectOf(() => logoutAction())).toBe('/login');
      expect(await clerk.currentUserId()).toBeNull();
    });
  });
});
