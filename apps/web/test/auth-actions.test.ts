import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { t, type MessageKey } from '@quart/shared';
import { acceptInviteFlow, loginFlow, signUpFlow } from '@/server/auth-flows';
import { createSession } from '@/server/auth/sessions';
import { viewerFromToken } from '@/server/auth/viewer';
import { signUpCompany } from '@/server/companies';
import { closeDb, type Db } from '@/server/db/client';
import { memberships, sessions, users } from '@/server/db/schema';
import { createInvite, previewInvite } from '@/server/invites';
import { createTestDb } from './helpers/db';

const NOW = new Date('2026-11-07T10:00:00Z');
const DAY = 86_400_000;
const PW = 'correct-horse-battery';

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
    password: PW,
    timezone: 'Africa/Tunis',
    locale: 'fr',
    ...over,
  });

describe('auth flows', () => {
  let db: Db;
  let outbox: string;
  // the per-file outbox of test/setup.ts, put back after each test
  const fileOutbox = process.env.MAIL_OUTBOX_DIR;
  beforeEach(async () => {
    db = await createTestDb();
    outbox = mkdtempSync(join(tmpdir(), 'quart-outbox-'));
    process.env.MAIL_OUTBOX_DIR = outbox;
  });
  afterEach(async () => {
    await closeDb(db);
    process.env.MAIL_OUTBOX_DIR = fileOutbox;
    rmSync(outbox, { recursive: true, force: true });
  });

  async function ownerViewer() {
    const { userId } = await signUpCompany(db, {
      companyName: 'Medina',
      ownerName: 'Mehdi Chérif',
      email: 'mehdi@example.com',
      password: PW,
      locale: 'fr',
      timezone: 'Africa/Tunis',
      now: NOW,
    });
    const token = (await createSession(db, userId, { kind: 'web', now: NOW })).token;
    return (await viewerFromToken(db, token, NOW))!;
  }

  describe('signUpFlow', () => {
    it('returns ok with a token that viewerFromToken accepts', async () => {
      const res = await signUpFlow(db, signUpForm(), { locale: 'en', now: NOW });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const viewer = await viewerFromToken(db, res.token, NOW, { kind: 'web' });
      expect(viewer?.name).toBe('Olive Owner');
      expect(viewer?.role).toBe('owner');
      expect(viewer?.locale).toBe('fr'); // the form's language choice, not the request locale
      expect(viewer?.timezone).toBe('Africa/Tunis');
    });

    it('falls back to the request locale when the form has none', async () => {
      const res = await signUpFlow(db, signUpForm({ locale: 'xx' }), { locale: 'en', now: NOW });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect((await viewerFromToken(db, res.token, NOW))?.locale).toBe('en');
    });

    it('reports each invalid field next to that field, in the request locale', async () => {
      const cases: [Record<string, string>, string, MessageKey][] = [
        [{ companyName: '  ' }, 'companyName', 'auth.error.companyName'],
        [{ ownerName: '' }, 'ownerName', 'auth.error.name'],
        [{ email: 'nope' }, 'email', 'auth.error.email'],
        [{ password: 'short' }, 'password', 'auth.error.password'],
        [{ timezone: 'Mars/Base' }, 'timezone', 'auth.error.timezone'],
      ];
      for (const [over, field, key] of cases) {
        for (const locale of ['fr', 'en'] as const) {
          const res = await signUpFlow(db, signUpForm(over), { locale, now: NOW });
          expect(res).toEqual({ ok: false, field, error: t(locale, key) });
        }
      }
    });

    it('translates email_taken onto the email field', async () => {
      await signUpFlow(db, signUpForm(), { locale: 'en', now: NOW });
      const res = await signUpFlow(db, signUpForm({ email: ' OWNER@example.com ' }), {
        locale: 'fr',
        now: NOW,
      });
      expect(res).toEqual({ ok: false, field: 'email', error: t('fr', 'auth.error.emailTaken') });
    });
  });

  describe('loginFlow', () => {
    it('returns the web token for correct credentials', async () => {
      await signUpFlow(db, signUpForm(), { locale: 'en', now: NOW });
      const res = await loginFlow(db, form({ email: 'Owner@Example.com', password: PW }), {
        locale: 'en',
        now: NOW,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(await viewerFromToken(db, res.token, NOW, { kind: 'web' })).not.toBeNull();
    });

    it("with a wrong password returns { ok:false, error: t(locale,'auth.invalid') }", async () => {
      await signUpFlow(db, signUpForm(), { locale: 'en', now: NOW });
      for (const locale of ['fr', 'en'] as const) {
        const res = await loginFlow(
          db,
          form({ email: 'owner@example.com', password: 'wrong-password-1' }),
          { locale, now: NOW },
        );
        expect(res).toMatchObject({ ok: false, error: t(locale, 'auth.invalid') });
      }
    });

    it('answers an unknown email exactly like a wrong password', async () => {
      const res = await loginFlow(db, form({ email: 'ghost@example.com', password: PW }), {
        locale: 'en',
        now: NOW,
      });
      expect(res).toMatchObject({ ok: false, error: t('en', 'auth.invalid') });
    });

    it('refuses a deactivated member, and leaves no session behind', async () => {
      await signUpFlow(db, signUpForm(), { locale: 'en', now: NOW });
      await db.delete(sessions); // drop the sign-up session
      await db.update(memberships).set({ status: 'deactivated' });
      const res = await loginFlow(db, form({ email: 'owner@example.com', password: PW }), {
        locale: 'fr',
        now: NOW,
      });
      expect(res).toMatchObject({ ok: false, error: t('fr', 'auth.deactivated') });
      expect(await db.select().from(sessions)).toHaveLength(0);
    });
  });

  describe('acceptInviteFlow', () => {
    async function invite(email = 'nour@example.com') {
      const viewer = await ownerViewer();
      return createInvite(db, viewer, { email, role: 'employee', now: NOW });
    }

    it('creates the account and returns a working web token', async () => {
      const { token } = await invite();
      const res = await acceptInviteFlow(db, token, form({ name: 'Nour Jaziri', password: PW }), {
        locale: 'fr',
        now: NOW,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const viewer = await viewerFromToken(db, res.token, NOW, { kind: 'web' });
      expect(viewer?.name).toBe('Nour Jaziri');
      expect(viewer?.role).toBe('employee');
      expect(viewer?.locale).toBe('fr');
    });

    it('for an expired invite returns the translated invite_expired message (FR and EN)', async () => {
      const { token } = await invite();
      const later = new Date(NOW.getTime() + 8 * DAY);
      for (const locale of ['fr', 'en'] as const) {
        const res = await acceptInviteFlow(db, token, form({ name: 'Nour', password: PW }), {
          locale,
          now: later,
        });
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
        password: PW,
        locale: 'en',
        timezone: 'Africa/Tunis',
        now: NOW,
      });
      for (const locale of ['fr', 'en'] as const) {
        const res = await acceptInviteFlow(db, token, form({ name: 'Nour', password: PW }), {
          locale,
          now: NOW,
        });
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
      const ctx = (locale: 'fr' | 'en') => ({ locale, now: NOW });
      const ok = await acceptInviteFlow(db, token, form({ name: 'Nour', password: PW }), ctx('en'));
      expect(ok.ok).toBe(true);
      expect(
        await acceptInviteFlow(db, token, form({ name: 'Nour', password: PW }), ctx('en')),
      ).toEqual({ ok: false, error: t('en', 'auth.error.inviteUsed') });
      expect(
        await acceptInviteFlow(db, 'nope', form({ name: 'Nour', password: PW }), ctx('fr')),
      ).toEqual({ ok: false, error: t('fr', 'auth.error.inviteNotFound') });
      expect(await acceptInviteFlow(db, token, form({ name: '', password: PW }), ctx('fr'))).toEqual({
        ok: false,
        field: 'name',
        error: t('fr', 'auth.error.name'),
      });
      expect(
        await acceptInviteFlow(db, token, form({ name: 'N', password: 'short' }), ctx('en')),
      ).toEqual({ ok: false, field: 'password', error: t('en', 'auth.error.password') });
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
      await acceptInviteFlow(db, token, form({ name: 'Nour', password: PW }), { locale: 'en', now: NOW });
      expect((await previewInvite(db, token, NOW)).state).toBe('used');
      expect((await previewInvite(db, 'nope', NOW)).state).toBe('missing');
    });
  });

  it('a device token never opens the web dashboard', async () => {
    const res = await signUpFlow(db, signUpForm(), { locale: 'en', now: NOW });
    expect(res.ok).toBe(true);
    const [u] = await db.select().from(users).where(eq(users.email, 'owner@example.com'));
    const device = await createSession(db, u!.id, { kind: 'device', now: NOW });
    expect(await viewerFromToken(db, device.token, NOW, { kind: 'web' })).toBeNull();
  });
});
