import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t, type MessageKey } from '@quart/shared';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ 'accept-language': 'fr-FR' }),
}));

import { acceptInviteAction, loginAction, signUpAction } from '@/app/(auth)/actions';
import { acceptInviteFlow, signUpFlow } from '@/server/auth-flows';
import { setClerkForTests } from '@/server/auth/clerk';
import { createFakeClerk } from '@/server/auth/clerk-fake';
import { viewerFromClerkUser } from '@/server/auth/viewer';
import { signUpCompany } from '@/server/companies';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { companies, invites, users } from '@/server/db/schema';
import { createInvite, previewInvite } from '@/server/invites';
import { createTestDb } from './helpers/db';

const NOW = new Date('2026-11-07T10:00:00Z');
const DAY = 86_400_000;

function form(values: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
}

const signUpForm = (over: Record<string, string> = {}) =>
  form({
    companyName: 'Acme',
    ownerName: 'Olive Owner',
    email: 'owner@example.com',
    timezone: 'Africa/Tunis',
    locale: 'fr',
    ...over,
  });

/** The flows act for a Clerk user whose address Clerk has verified (Plan 3C Task 3 checks it). */
const as = (clerkUserId: string, locale: 'fr' | 'en' = 'en', now = NOW) => ({ locale, now, clerkUserId });

describe('auth flows', () => {
  let db: Db;
  let outbox: string;
  // the per-file outbox of test/setup.ts, put back after each test
  const fileOutbox = process.env.MAIL_OUTBOX_DIR;
  beforeEach(async () => {
    db = await createTestDb();
    setDbForTests(db);
    setClerkForTests(createFakeClerk({ now: () => NOW }));
    outbox = mkdtempSync(join(tmpdir(), 'quart-outbox-'));
    process.env.MAIL_OUTBOX_DIR = outbox;
  });
  afterEach(async () => {
    setClerkForTests(null);
    resetDbForTests();
    await closeDb(db);
    process.env.MAIL_OUTBOX_DIR = fileOutbox;
    rmSync(outbox, { recursive: true, force: true });
  });

  async function ownerViewer() {
    await signUpCompany(db, {
      companyName: 'Medina',
      ownerName: 'Mehdi Chérif',
      email: 'mehdi@example.com',
      clerkUserId: 'user_mehdi',
      locale: 'fr',
      timezone: 'Africa/Tunis',
      now: NOW,
    });
    return (await viewerFromClerkUser(db, 'user_mehdi', NOW))!;
  }

  describe('signUpFlow', () => {
    it("creates the company for the Clerk user, who is then its owner's viewer", async () => {
      const res = await signUpFlow(db, signUpForm(), as('user_olive'));
      expect(res.ok).toBe(true);
      const viewer = await viewerFromClerkUser(db, 'user_olive', NOW);
      expect(viewer?.name).toBe('Olive Owner');
      expect(viewer?.role).toBe('owner');
      expect(viewer?.locale).toBe('fr'); // the form's language choice, not the request locale
      expect(viewer?.timezone).toBe('Africa/Tunis');
      expect(res.ok && res.userId).toBe(viewer?.userId);
    });

    it('falls back to the request locale when the form has none', async () => {
      const res = await signUpFlow(db, signUpForm({ locale: 'xx' }), as('user_olive'));
      expect(res.ok).toBe(true);
      expect((await viewerFromClerkUser(db, 'user_olive', NOW))?.locale).toBe('en');
    });

    it('reports each invalid field next to that field, in the request locale', async () => {
      const cases: [Record<string, string>, string, MessageKey][] = [
        [{ companyName: '  ' }, 'companyName', 'auth.error.companyName'],
        [{ ownerName: '' }, 'ownerName', 'auth.error.name'],
        [{ email: 'nope' }, 'email', 'auth.error.email'],
        [{ timezone: 'Mars/Base' }, 'timezone', 'auth.error.timezone'],
      ];
      for (const [over, field, key] of cases) {
        for (const locale of ['fr', 'en'] as const) {
          const res = await signUpFlow(db, signUpForm(over), as('user_olive', locale));
          expect(res).toEqual({ ok: false, field, error: t(locale, key) });
        }
      }
      expect(await db.select().from(companies)).toEqual([]);
    });

    it('a password is no longer Quart’s to check: the form’s field is ignored', async () => {
      expect((await signUpFlow(db, signUpForm({ password: 'x' }), as('user_olive'))).ok).toBe(true);
    });

    it('translates email_taken onto the email field', async () => {
      await signUpFlow(db, signUpForm(), as('user_olive'));
      const res = await signUpFlow(db, signUpForm({ email: ' OWNER@example.com ' }), as('user_other', 'fr'));
      expect(res).toEqual({ ok: false, field: 'email', error: t('fr', 'auth.error.emailTaken') });
    });
  });

  describe('acceptInviteFlow', () => {
    async function invite(email = 'nour@example.com') {
      const viewer = await ownerViewer();
      return createInvite(db, viewer, { email, role: 'employee', now: NOW });
    }

    it('creates the member, linked to the Clerk user who accepts', async () => {
      const { token } = await invite();
      const res = await acceptInviteFlow(db, token, form({ name: 'Nour Jaziri' }), as('user_nour', 'fr'));
      expect(res.ok).toBe(true);
      const viewer = await viewerFromClerkUser(db, 'user_nour', NOW);
      expect(viewer?.name).toBe('Nour Jaziri');
      expect(viewer?.role).toBe('employee');
      expect(viewer?.locale).toBe('fr');
    });

    it('for an expired invite returns the translated invite_expired message (FR and EN)', async () => {
      const { token } = await invite();
      const later = new Date(NOW.getTime() + 8 * DAY);
      for (const locale of ['fr', 'en'] as const) {
        const res = await acceptInviteFlow(db, token, form({ name: 'Nour' }), as('user_nour', locale, later));
        expect(res).toEqual({ ok: false, error: t(locale, 'auth.error.inviteExpired') });
      }
      expect(t('fr', 'auth.error.inviteExpired')).not.toBe(t('en', 'auth.error.inviteExpired'));
    });

    it('for an address that already has an account returns a message with no field (the form has no email field)', async () => {
      const { token } = await invite('taken@example.com');
      await signUpCompany(db, {
        companyName: 'Other',
        ownerName: 'Taken Person',
        email: 'taken@example.com',
        locale: 'en',
        timezone: 'Africa/Tunis',
        now: NOW,
      });
      for (const locale of ['fr', 'en'] as const) {
        const res = await acceptInviteFlow(db, token, form({ name: 'Nour' }), as('user_nour', locale));
        expect(res).toEqual({ ok: false, error: t(locale, 'auth.error.inviteEmailTaken') });
        expect(res).not.toHaveProperty('field');
      }
      // The address belongs to an account in another company: logging in won't join this one,
      // so the message asks for another address instead.
      expect(t('en', 'auth.error.inviteEmailTaken')).toMatch(/another company.*different address/);
      expect(t('fr', 'auth.error.inviteEmailTaken')).toMatch(/autre entreprise.*autre adresse/);
    });

    it('maps used, unknown and field problems to translated messages', async () => {
      const { token } = await invite();
      const ok = await acceptInviteFlow(db, token, form({ name: 'Nour' }), as('user_nour'));
      expect(ok.ok).toBe(true);
      expect(await acceptInviteFlow(db, token, form({ name: 'Nour' }), as('user_nour'))).toEqual({
        ok: false,
        error: t('en', 'auth.error.inviteUsed'),
      });
      expect(await acceptInviteFlow(db, 'nope', form({ name: 'Nour' }), as('user_nour', 'fr'))).toEqual({
        ok: false,
        error: t('fr', 'auth.error.inviteNotFound'),
      });
      expect(await acceptInviteFlow(db, token, form({ name: '' }), as('user_nour', 'fr'))).toEqual({
        ok: false,
        field: 'name',
        error: t('fr', 'auth.error.name'),
      });
    });
  });

  describe('previewInvite', () => {
    it('describes valid, expired, used and missing invites', async () => {
      const viewer = await ownerViewer();
      const { token } = await createInvite(db, viewer, {
        email: 'nour@example.com',
        role: 'manager',
        now: NOW,
      });
      const valid = await previewInvite(db, token, NOW);
      expect(valid).toMatchObject({
        state: 'valid',
        companyName: 'Medina',
        inviterName: 'Mehdi Chérif',
        email: 'nour@example.com',
        role: 'manager',
      });
      const expired = await previewInvite(db, token, new Date(NOW.getTime() + 8 * DAY));
      expect(expired.state).toBe('expired');
      expect(expired.state === 'expired' && expired.expiresAt.getTime()).toBe(NOW.getTime() + 7 * DAY);
      await acceptInviteFlow(db, token, form({ name: 'Nour' }), as('user_nour'));
      expect((await previewInvite(db, token, NOW)).state).toBe('used');
      expect((await previewInvite(db, 'nope', NOW)).state).toBe('missing');
    });
  });

  describe('the forms, until Clerk’s custom flows replace them (Plan 3C Task 3)', () => {
    it('sign-up, log-in and invite acceptance write nothing and say so', async () => {
      const viewer = await ownerViewer();
      const { token } = await createInvite(db, viewer, { email: 'nour@example.com', role: 'employee', now: NOW });
      const before = { users: await db.select().from(users), invites: await db.select().from(invites) };
      const generic = t('fr', 'auth.generic');
      expect(await signUpAction({}, signUpForm({ password: 'correct-horse-battery' }))).toEqual({
        error: generic,
        values: { companyName: 'Acme', ownerName: 'Olive Owner', email: 'owner@example.com', timezone: 'Africa/Tunis', locale: 'fr' },
      });
      expect(await loginAction({}, form({ email: 'mehdi@example.com', password: 'whatever-1' }))).toEqual({
        error: generic,
        values: { email: 'mehdi@example.com' },
      });
      expect(await acceptInviteAction(token, {}, form({ name: 'Nour', password: 'whatever-1' }))).toEqual({
        error: generic,
        values: { name: 'Nour' },
      });
      expect(await db.select().from(companies)).toHaveLength(1);
      expect({ users: await db.select().from(users), invites: await db.select().from(invites) }).toEqual(before);
    });
  });
});
