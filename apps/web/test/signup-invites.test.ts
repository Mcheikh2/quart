import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

  const accept = (token: string, now = T0, name = 'A') =>
    acceptInvite(db, { token, name, clerkUserId: 'user_a', locale: 'en', now });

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
      clerkUserId: 'user_nina',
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
    await expect(accept(inv.token)).rejects.toMatchObject({ code: 'invite_used' });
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
    await expect(accept(inv.token)).rejects.toMatchObject({ code: 'email_taken' });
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
});
