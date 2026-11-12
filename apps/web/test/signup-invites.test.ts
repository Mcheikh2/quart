import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClerkUserInfo } from '@/server/auth/clerk';
import { normalizeEmail } from '@/server/auth/sessions';
import { signUpCompany } from '@/server/companies';
import { acceptInvite, createInvite } from '@/server/invites';
import { closeDb, type Db } from '@/server/db/client';
import { auditLog, companies, invites, memberships, schedules, users } from '@/server/db/schema';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';

const T0 = new Date('2026-11-07T10:00:00Z');
const DAY = 86_400_000;

const signUpInput = {
  companyName: 'Acme',
  ownerName: 'Olive Owner',
  email: 'owner@example.com',
  clerkUserId: 'user_olive',
  locale: 'en' as const,
  timezone: 'Africa/Tunis',
  now: T0,
};

describe('sign-up and invites', () => {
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

  function mails() {
    return readdirSync(outbox).map(
      (f) =>
        JSON.parse(readFileSync(join(outbox, f), 'utf8')) as {
          to: string;
          subject: string;
          text: string;
          createdAt: string;
        },
    );
  }

  async function ownerViewer(over: { locale?: 'fr' | 'en'; role?: 'owner' | 'employee' } = {}) {
    const company = await insertCompany(db, { name: 'Acme' });
    const user = await insertUser(db, { name: 'Olive Owner' });
    const m = await insertMembership(db, company.id, user.id, over.role ?? 'owner');
    return {
      company,
      user,
      viewer: viewerFor(m, { locale: over.locale ?? 'en', name: 'Olive Owner' }),
    };
  }

  /** The Clerk user who accepts: by default, one whose VERIFIED primary address is `email`. */
  const clerkUser = (email: string | null, over: Partial<ClerkUserInfo> = {}): ClerkUserInfo => ({
    id: 'user_a',
    primaryEmail: email,
    emailVerified: true,
    name: '',
    totpEnabled: false,
    unsafeMetadata: {},
    ...over,
  });

  const accept = (token: string, now = T0, name = 'A', email = 'a@example.com') =>
    acceptInvite(db, { token, name, clerkUser: clerkUser(email), locale: 'en', now });

  it('normalizeEmail trims and lowercases', () => {
    expect(normalizeEmail('  Foo@Example.COM ')).toBe('foo@example.com');
  });

  it('sign-up creates an active company on the trial plan ending in 14 days', async () => {
    const res = await signUpCompany(db, { ...signUpInput, email: '  Owner@Example.com ' });
    const [company] = await db.select().from(companies).where(eq(companies.id, res.companyId));
    expect(company).toMatchObject({
      status: 'active',
      plan: 'trial',
      // unlimited during the trial; nothing billed yet
      seats: null,
      billingPeriod: null,
      statusChangedAt: null,
    });
    expect(company!.trialEndsAt!.getTime()).toBe(T0.getTime() + 14 * DAY);
    const [m] = await db.select().from(memberships).where(eq(memberships.id, res.membershipId));
    expect(m!.role).toBe('owner');
    expect(m!.companyId).toBe(res.companyId);
    const [u] = await db.select().from(users).where(eq(users.id, res.userId));
    // the owner is linked to the Clerk user who signed up
    expect(u).toMatchObject({ email: 'owner@example.com', clerkUserId: 'user_olive' });
    const sched = await db.select().from(schedules).where(eq(schedules.companyId, res.companyId));
    expect(sched).toHaveLength(1);
    expect(sched[0]).toMatchObject({
      scope: 'company',
      weekdays: [1, 2, 3, 4, 5],
      startMinute: 540,
      endMinute: 1080,
    });
    const audits = await db.select().from(auditLog).where(eq(auditLog.action, 'company.signed_up'));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.companyId).toBe(res.companyId);
  });

  it('sign-up rejects duplicate email', async () => {
    await signUpCompany(db, signUpInput);
    await expect(
      signUpCompany(db, { ...signUpInput, email: 'OWNER@example.com' }),
    ).rejects.toMatchObject({ code: 'email_taken', status: 409 });
  });

  it('duplicate email leaves no partial company behind', async () => {
    await signUpCompany(db, signUpInput);
    await expect(
      signUpCompany(db, { ...signUpInput, companyName: 'Second' }),
    ).rejects.toMatchObject({ code: 'email_taken' });
    expect(await db.select().from(companies)).toHaveLength(1);
    expect(await db.select().from(memberships)).toHaveLength(1);
    expect(await db.select().from(schedules)).toHaveLength(1);
  });

  it('sign-up validates input', async () => {
    const bad = [
      { companyName: '   ' },
      { ownerName: '' },
      { email: 'not-an-email' },
      { timezone: 'Mars/Olympus' },
    ];
    for (const over of bad) {
      await expect(signUpCompany(db, { ...signUpInput, ...over })).rejects.toMatchObject({
        code: 'validation',
        status: 422,
      });
    }
    expect(await db.select().from(companies)).toHaveLength(0);
  });

  it('invite and accept', async () => {
    const { company, viewer } = await ownerViewer();
    const inv = await createInvite(db, viewer, {
      email: ' New@Example.com ',
      role: 'manager',
      now: T0,
    });
    expect(inv.url).toBe(`http://localhost:3000/invite/${inv.token}`);
    const res = await acceptInvite(db, {
      token: inv.token,
      name: 'Nina New',
      // Clerk keeps the address as typed; the invite's is normalised
      clerkUser: clerkUser(' New@Example.COM ', { id: 'user_nina' }),
      locale: 'fr',
      now: new Date(T0.getTime() + DAY),
    });
    const [m] = await db.select().from(memberships).where(eq(memberships.id, res.membershipId));
    expect(m).toMatchObject({ role: 'manager', companyId: company.id, userId: res.userId });
    const [u] = await db.select().from(users).where(eq(users.id, res.userId));
    expect(u).toMatchObject({ email: 'new@example.com', locale: 'fr', name: 'Nina New', clerkUserId: 'user_nina' });
    const [row] = await db.select().from(invites).where(eq(invites.id, inv.inviteId));
    expect(row!.acceptedAt).not.toBeNull();
    const actions = (await db.select().from(auditLog)).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['invite.created', 'invite.accepted']));
    await expect(accept(inv.token, T0, 'A', 'new@example.com')).rejects.toMatchObject({ code: 'invite_used' });
  });

  it('expired invite', async () => {
    const { viewer } = await ownerViewer();
    const inv = await createInvite(db, viewer, { email: 'a@example.com', role: 'employee', now: T0 });
    await expect(accept(inv.token, new Date(T0.getTime() + 8 * DAY))).rejects.toMatchObject({
      code: 'invite_expired',
    });
  });

  it('unknown token and an empty name are rejected', async () => {
    await expect(accept('nope')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    const { viewer } = await ownerViewer();
    const inv = await createInvite(db, viewer, { email: 'a@example.com', role: 'employee', now: T0 });
    await expect(accept(inv.token, T0, '  ')).rejects.toMatchObject({ code: 'validation' });
  });

  it('accept gives email_taken when the email already has an account; invite stays pending', async () => {
    const { viewer } = await ownerViewer();
    await insertUser(db, { email: 'taken@example.com' });
    const inv = await createInvite(db, viewer, {
      email: 'taken@example.com',
      role: 'employee',
      now: T0,
    });
    await expect(accept(inv.token, T0, 'A', 'taken@example.com')).rejects.toMatchObject({ code: 'email_taken' });
    const [row] = await db.select().from(invites).where(eq(invites.id, inv.inviteId));
    expect(row!.acceptedAt).toBeNull();
  });

  it('employee cannot invite', async () => {
    const { viewer } = await ownerViewer({ role: 'employee' });
    await expect(
      createInvite(db, viewer, { email: 'a@example.com', role: 'employee', now: T0 }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
  });

  it('owner role is not invitable', async () => {
    const { viewer } = await ownerViewer();
    await expect(
      createInvite(db, viewer, { email: 'a@example.com', role: 'owner' as never, now: T0 }),
    ).rejects.toMatchObject({ code: 'validation' });
  });

  it('inviting an existing member gives already_member', async () => {
    const { company, viewer } = await ownerViewer();
    const u = await insertUser(db, { email: 'member@example.com' });
    await insertMembership(db, company.id, u.id, 'employee');
    await expect(
      createInvite(db, viewer, { email: 'Member@example.com', role: 'employee', now: T0 }),
    ).rejects.toMatchObject({ code: 'already_member', status: 409 });
  });

  it('re-inviting replaces the pending invite', async () => {
    const { company, viewer } = await ownerViewer();
    const first = await createInvite(db, viewer, { email: 'a@example.com', role: 'employee', now: T0 });
    const second = await createInvite(db, viewer, { email: 'A@example.com', role: 'admin', now: T0 });
    const rows = await db
      .select()
      .from(invites)
      .where(and(eq(invites.companyId, company.id), eq(invites.email, 'a@example.com')));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: second.inviteId, role: 'admin' });
    expect(second.token).not.toBe(first.token);
    await expect(accept(first.token)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('invite writes outbox mail', async () => {
    const { viewer } = await ownerViewer({ locale: 'fr' });
    const inv = await createInvite(db, viewer, { email: 'a@example.com', role: 'employee', now: T0 });
    const sent = mails();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('a@example.com');
    expect(sent[0]!.text).toContain(inv.url);
    expect(sent[0]!.text).toContain('7 jours');
    expect(sent[0]!.subject).toBe('Olive Owner vous invite à rejoindre Acme sur Quart');
    expect(Number.isNaN(Date.parse(sent[0]!.createdAt))).toBe(false);
  });

  it('invite mail is English for an English inviter', async () => {
    const { viewer } = await ownerViewer({ locale: 'en' });
    await createInvite(db, viewer, { email: 'a@example.com', role: 'employee', now: T0 });
    expect(mails()[0]!.subject).toBe('Olive Owner invited you to join Acme on Quart');
  });

  /* Plan 3C: only the invited address, verified by Clerk, accepts. */
  describe('invite: who may accept, by their Clerk account', () => {
    async function pending(email = 'rami.saidi@medinadigital.tn') {
      const { viewer, company } = await ownerViewer();
      return { company, ...(await createInvite(db, viewer, { email, role: 'employee', now: T0 })) };
    }
    const nothingWritten = async (inviteId: string) => {
      const [row] = await db.select().from(invites).where(eq(invites.id, inviteId));
      expect(row!.acceptedAt).toBeNull();
      expect(await db.select().from(users).where(eq(users.email, 'rami.saidi@medinadigital.tn'))).toEqual([]);
    };

    it('invite: unverified email refused', async () => {
      const inv = await pending();
      await expect(
        acceptInvite(db, {
          token: inv.token,
          name: 'Rami Saidi',
          clerkUser: clerkUser('rami.saidi@medinadigital.tn', { id: 'user_rami', emailVerified: false }),
          locale: 'fr',
          now: T0,
        }),
      ).rejects.toMatchObject({ code: 'email_unverified', status: 403 });
      // no address at all is no better
      await expect(
        acceptInvite(db, { token: inv.token, name: 'Rami', clerkUser: clerkUser(null, { id: 'user_rami' }), locale: 'fr', now: T0 }),
      ).rejects.toMatchObject({ code: 'email_unverified' });
      await nothingWritten(inv.inviteId);
    });

    it('invite: different verified email refused (any signed-in account holding the link is not enough)', async () => {
      const inv = await pending();
      for (const other of ['someone@else.tn', 'rami.saidi@medinadigital.tn.evil.example', 'rami.saidi+x@medinadigital.tn']) {
        await expect(
          acceptInvite(db, { token: inv.token, name: 'Rami', clerkUser: clerkUser(other, { id: 'user_other' }), locale: 'fr', now: T0 }),
        ).rejects.toMatchObject({ code: 'invite_wrong_email', status: 403 });
      }
      await nothingWritten(inv.inviteId);
    });

    it('invite: an address changed in Clerk after the invite no longer matches', async () => {
      const inv = await pending();
      // the person was invited as rami.saidi@…, then made another address primary in Clerk
      const now = clerkUser('rami@perso.tn', { id: 'user_rami' });
      await expect(
        acceptInvite(db, { token: inv.token, name: 'Rami', clerkUser: now, locale: 'fr', now: T0 }),
      ).rejects.toMatchObject({ code: 'invite_wrong_email' });
      await nothingWritten(inv.inviteId);
    });

    it('invite: member of another company refused', async () => {
      const inv = await pending();
      const other = await insertCompany(db, { name: 'Carthage Studio' });
      const rami = await insertUser(db, { email: 'rami.saidi@medinadigital.tn', clerkUserId: 'user_rami' });
      await insertMembership(db, other.id, rami.id, 'employee');
      await expect(
        acceptInvite(db, {
          token: inv.token,
          name: 'Rami',
          clerkUser: clerkUser('rami.saidi@medinadigital.tn', { id: 'user_rami' }),
          locale: 'fr',
          now: T0,
        }),
      ).rejects.toMatchObject({ code: 'already_member', status: 409 });
      const [row] = await db.select().from(invites).where(eq(invites.id, inv.inviteId));
      expect(row!.acceptedAt).toBeNull();
      expect(await db.select().from(memberships).where(eq(memberships.userId, rami.id))).toHaveLength(1);
    });

    it('a Clerk account already linked to another Quart user gets already_member, not a 500', async () => {
      const inv = await pending();
      // the Clerk account is linked to a different Quart user (another address, another company)
      const other = await insertCompany(db, { name: 'Carthage Studio' });
      const linked = await insertUser(db, { email: 'old@carthage.tn', clerkUserId: 'user_rami' });
      await insertMembership(db, other.id, linked.id, 'employee');
      await expect(
        acceptInvite(db, {
          token: inv.token,
          name: 'Rami',
          clerkUser: clerkUser('rami.saidi@medinadigital.tn', { id: 'user_rami' }),
          locale: 'fr',
          now: T0,
        }),
      ).rejects.toMatchObject({ code: 'already_member', status: 409 });
      await nothingWritten(inv.inviteId);
    });

    it('invite: matching verified email accepted, case and spaces aside, and linked to that Clerk user', async () => {
      const inv = await pending();
      const res = await acceptInvite(db, {
        token: inv.token,
        name: ' Rami Saidi ',
        clerkUser: clerkUser('  Rami.Saidi@MedinaDigital.TN ', { id: 'user_rami' }),
        locale: 'fr',
        now: T0,
      });
      const [u] = await db.select().from(users).where(eq(users.id, res.userId));
      expect(u).toMatchObject({ email: 'rami.saidi@medinadigital.tn', clerkUserId: 'user_rami', name: 'Rami Saidi' });
      const [m] = await db.select().from(memberships).where(eq(memberships.id, res.membershipId));
      expect(m).toMatchObject({ companyId: inv.company.id, role: 'employee', status: 'active' });
    });

    it('accepts by the invite id too (a signed-in account whose address has a pending invite), with the same checks', async () => {
      const inv = await pending();
      await expect(
        acceptInvite(db, { inviteId: inv.inviteId, name: 'Rami', clerkUser: clerkUser('x@y.tn', { id: 'user_x' }), locale: 'fr', now: T0 }),
      ).rejects.toMatchObject({ code: 'invite_wrong_email' });
      await expect(
        acceptInvite(db, {
          inviteId: '00000000-0000-4000-8000-000000000000',
          name: 'Rami',
          clerkUser: clerkUser('rami.saidi@medinadigital.tn', { id: 'user_rami' }),
          locale: 'fr',
          now: T0,
        }),
      ).rejects.toMatchObject({ code: 'not_found' });
      const res = await acceptInvite(db, {
        inviteId: inv.inviteId,
        name: 'Rami',
        clerkUser: clerkUser('rami.saidi@medinadigital.tn', { id: 'user_rami' }),
        locale: 'fr',
        now: T0,
      });
      expect(res.userId).toBeTruthy();
    });
  });
});
