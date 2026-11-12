/**
 * The web session on Clerk (spec §4.1, §5.2, §8): `getWebViewer()` maps the Clerk session's user
 * to Quart's user (by `clerk_user_id`, or once by a VERIFIED matching email) and their membership.
 * `resolveClerkUser` says what a Clerk account without a usable Quart user is: no user yet (with a
 * pending invite or a sign-up draft), deactivated, or a seller. Everything runs against the fake
 * seam; the start-up checks keep the fake out of production.
 */
import { eq } from 'drizzle-orm';
import { NextRequest, type NextFetchEvent } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const jar = vi.hoisted(() => ({ values: new Map<string, string>(), deleted: [] as string[], host: 'localhost:3200' }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: () => {},
    delete: (name: string) => {
      jar.deleted.push(name);
      jar.values.delete(name);
    },
  }),
  headers: async () => new Headers({ host: jar.host }),
}));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect to ${url}`), { redirectedTo: url });
  },
}));

import { logoutAction } from '@/app/(auth)/actions';
import { adminFromClerk } from '@/server/admin/require-admin';
import { getClerk, setClerkForTests } from '@/server/auth/clerk';
import {
  FAKE_SESSION_COOKIE,
  createFakeClerk,
  encodeFakeSession,
  fakeClerkIdFor,
  fakeModeClerk,
  type FakeClerk,
} from '@/server/auth/clerk-fake';
import { CLERK_USER_CACHE_MAX, CLERK_USER_TTL_MS, clerkUser, forgetClerkUser } from '@/server/auth/clerk-users';
import { handleClerkEvent } from '@/server/clerk-webhooks';
import { isLoopbackHost } from '@/server/loopback';
import { secondFactorAge, signupDraftFrom, userInfoFromJSON } from '@/server/auth/clerk-types';
import { resolveClerkUser, viewerFromClerkUser } from '@/server/auth/viewer';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { auditLog, companies, invites, memberships, users } from '@/server/db/schema';
import { clerkMode } from '@/server/env';
import { getWebViewer, requireWebViewer } from '@/server/web-session';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';

const NOW = new Date('2026-11-12T10:00:00Z');
const DAY = 86_400_000;

let db: Db;
let clerk: FakeClerk;
beforeEach(async () => {
  db = await createTestDb();
  setDbForTests(db);
  clerk = createFakeClerk({ now: () => NOW });
  setClerkForTests(clerk);
  jar.values = new Map();
  jar.deleted.length = 0;
  jar.host = 'localhost:3200';
});
afterEach(async () => {
  setClerkForTests(null);
  resetDbForTests();
  vi.unstubAllEnvs();
  await closeDb(db);
});

/** A member of Acme whose Quart user is linked to `clerkUserId` (or unlinked, with null). */
async function member(opts: {
  clerkUserId: string | null;
  email?: string;
  role?: 'owner' | 'manager' | 'employee';
  status?: 'active' | 'deactivated';
  name?: string;
  locale?: 'fr' | 'en';
  timezone?: string | null;
}) {
  const company = await insertCompany(db, { name: 'Acme', timezone: 'Africa/Tunis' });
  const user = await insertUser(db, {
    clerkUserId: opts.clerkUserId,
    email: opts.email ?? 'sam@example.com',
    name: opts.name ?? 'Sam',
    locale: opts.locale ?? 'en',
    timezone: opts.timezone ?? null,
  });
  const membership = await insertMembership(db, company.id, user.id, opts.role ?? 'manager', opts.status ?? 'active');
  return { company, user, membership };
}

const linkOf = async (userId: string) =>
  (await db.select({ clerkUserId: users.clerkUserId }).from(users).where(eq(users.id, userId)))[0]!.clerkUserId;

describe('getWebViewer', () => {
  it('getWebViewer maps a Clerk user to their Quart viewer', async () => {
    const { company, user, membership } = await member({ clerkUserId: 'user_sam' });
    clerk.addUser({ id: 'user_sam', email: 'sam@example.com', name: 'Sam' });
    clerk.signIn('user_sam');
    expect(await getWebViewer()).toEqual({
      userId: user.id,
      name: 'Sam',
      locale: 'en',
      timezone: 'Africa/Tunis',
      isSuperAdmin: false,
      membershipId: membership.id,
      companyId: company.id,
      role: 'manager',
      companyStatus: 'active',
      companyFrozenSince: null,
    });
    // a linked user is found by the link alone: Clerk is not asked about them
    expect(clerk.calls.filter((c) => c === 'getUser')).toEqual([]);
    expect(await requireWebViewer()).toMatchObject({ userId: user.id });
  });

  it("the user's own time zone wins over the company's", async () => {
    await member({ clerkUserId: 'user_sam', timezone: 'Europe/Paris' });
    clerk.signIn('user_sam');
    expect((await getWebViewer())?.timezone).toBe('Europe/Paris');
  });

  it('no Clerk session → null; deactivated member → null', async () => {
    const { membership } = await member({ clerkUserId: 'user_sam' });
    expect(await getWebViewer()).toBeNull();
    await expect(requireWebViewer()).rejects.toMatchObject({ redirectedTo: '/login' });

    clerk.signIn('user_sam');
    await db.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.id, membership.id));
    expect(await getWebViewer()).toBeNull();
    await expect(requireWebViewer()).rejects.toMatchObject({ redirectedTo: '/login' });

    // a Clerk account Quart doesn't know is no viewer either, and no Quart user is made for it
    clerk.addUser({ id: 'user_ghost', email: 'ghost@example.com' });
    clerk.signIn('user_ghost');
    expect(await getWebViewer()).toBeNull();
    expect(await db.select().from(users)).toHaveLength(1);
  });

  it('a suspended company still has a viewer, whom requireWebViewer sends to /suspended', async () => {
    const { company } = await member({ clerkUserId: 'user_sam' });
    await db.update(companies).set({ status: 'suspended', statusChangedAt: NOW, frozenSince: NOW }).where(eq(companies.id, company.id));
    clerk.signIn('user_sam');
    expect(await getWebViewer()).toMatchObject({ companyStatus: 'suspended', companyFrozenSince: NOW });
    await expect(requireWebViewer()).rejects.toMatchObject({ redirectedTo: '/suspended' });
  });

  it('a seller is never a customer, with or without a membership', async () => {
    await insertUser(db, { clerkUserId: 'user_seller', email: 'seller@quart.app', isSuperAdmin: true });
    clerk.signIn('user_seller');
    expect(await getWebViewer()).toBeNull();
    const { user } = await member({ clerkUserId: 'user_both', email: 'both@example.com' });
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, user.id));
    clerk.signIn('user_both');
    expect(await getWebViewer()).toBeNull();
  });

  it('signing out ends the Clerk session and goes back to the log-in page', async () => {
    await member({ clerkUserId: 'user_sam' });
    clerk.signIn('user_sam');
    await expect(logoutAction()).rejects.toMatchObject({ redirectedTo: '/login' });
    expect(await getClerk().currentUserId()).toBeNull();
    expect(await getWebViewer()).toBeNull();
  });
});

describe('linking a Clerk account to an existing Quart user (spec §5.2)', () => {
  it('an unlinked user with a verified matching email is linked once', async () => {
    const { user } = await member({ clerkUserId: null, email: 'nour@example.com', name: 'Nour' });
    clerk.addUser({ id: 'user_nour', email: 'Nour@Example.com' });

    expect(await viewerFromClerkUser(db, 'user_nour', NOW)).toMatchObject({ userId: user.id, name: 'Nour' });
    expect(await linkOf(user.id)).toBe('user_nour');
    const linked = await db.select().from(auditLog).where(eq(auditLog.action, 'user.clerk_linked'));
    expect(linked).toMatchObject([{ actorUserId: user.id, targetType: 'user', targetId: user.id, createdAt: NOW }]);

    // from now on the link alone finds them: Clerk is asked once, the link is written once
    expect(await viewerFromClerkUser(db, 'user_nour', NOW)).toMatchObject({ userId: user.id });
    expect(clerk.calls.filter((c) => c === 'getUser')).toEqual(['getUser']);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, 'user.clerk_linked'))).toHaveLength(1);

    // a second Clerk account with the same address can't take the user over
    clerk.addUser({ id: 'user_other', email: 'nour@example.com' });
    expect(await viewerFromClerkUser(db, 'user_other', NOW)).toBeNull();
    expect(await linkOf(user.id)).toBe('user_nour');
  });

  it('an unverified email never links', async () => {
    const { user } = await member({ clerkUserId: null, email: 'nour@example.com' });
    clerk.addUser({ id: 'user_nour', email: 'nour@example.com', emailVerified: false });
    expect(await viewerFromClerkUser(db, 'user_nour', NOW)).toBeNull();
    expect(await resolveClerkUser(db, 'user_nour', NOW)).toEqual({ kind: 'no_user', pendingInvite: null, signupDraft: null });
    expect(await linkOf(user.id)).toBeNull();
    expect(await db.select().from(auditLog)).toEqual([]);

    // verified later: it links then (Clerk's user.updated webhook makes Quart forget the old answer)
    clerk.updateUser('user_nour', { emailVerified: true });
    forgetClerkUser('user_nour');
    expect(await viewerFromClerkUser(db, 'user_nour', NOW)).toMatchObject({ userId: user.id });
  });

  it("an unlinked seller is never linked by email: only superadmin:grant links a seller", async () => {
    const seller = await insertUser(db, { clerkUserId: null, email: 'seller@quart.app', isSuperAdmin: true });
    clerk.addUser({ id: 'user_claimant', email: 'Seller@Quart.app', totpEnabled: true });
    clerk.signIn('user_claimant', { secondFactorAgeMinutes: 1 });
    expect(await viewerFromClerkUser(db, 'user_claimant', NOW)).toBeNull();
    expect(await resolveClerkUser(db, 'user_claimant', NOW)).toEqual({ kind: 'no_user', pendingInvite: null, signupDraft: null });
    expect(await getWebViewer()).toBeNull();
    expect(await adminFromClerk(db, clerk, NOW)).toBeNull();
    expect(await linkOf(seller.id)).toBeNull();
    expect(await db.select().from(auditLog)).toEqual([]);
  });

  it('a different verified email, or a user linked to another Clerk account, never links', async () => {
    const { user } = await member({ clerkUserId: 'user_first', email: 'nour@example.com' });
    clerk.addUser({ id: 'user_second', email: 'nour@example.com' });
    clerk.addUser({ id: 'user_third', email: 'someone-else@example.com' });
    expect(await viewerFromClerkUser(db, 'user_second', NOW)).toBeNull();
    expect(await viewerFromClerkUser(db, 'user_third', NOW)).toBeNull();
    expect(await linkOf(user.id)).toBe('user_first');
  });
});

describe('resolveClerkUser', () => {
  async function owner() {
    const company = await insertCompany(db, { name: 'Medina Digital' });
    const user = await insertUser(db, { clerkUserId: 'user_owner', email: 'owner@medina.tn' });
    await insertMembership(db, company.id, user.id, 'owner');
    return { company, user };
  }
  async function invite(companyId: string, invitedBy: string, over: Partial<typeof invites.$inferInsert> = {}) {
    const [row] = await db
      .insert(invites)
      .values({
        companyId,
        email: 'nour@example.com',
        role: 'employee',
        tokenHash: `hash-${Math.random()}`,
        invitedByUserId: invitedBy,
        expiresAt: new Date(NOW.getTime() + 7 * DAY),
        ...over,
      })
      .returning();
    return row!;
  }

  it('resolveClerkUser returns no_user with the pending invite / signup draft', async () => {
    const { company, user } = await owner();
    const pending = await invite(company.id, user.id);
    clerk.addUser({ id: 'user_nour', email: 'NOUR@example.com' });
    expect(await resolveClerkUser(db, 'user_nour', NOW)).toEqual({ kind: 'no_user', pendingInvite: pending.id, signupDraft: null });

    // an interrupted sign-up: the company fields Quart's form left in the sign-up's unsafeMetadata
    clerk.addUser({
      id: 'user_new',
      email: 'new@example.com',
      unsafeMetadata: { companyName: '  Oasis Retail ', timezone: 'Africa/Tunis', locale: 'fr', other: 'ignored' },
    });
    expect(await resolveClerkUser(db, 'user_new', NOW)).toEqual({
      kind: 'no_user',
      pendingInvite: null,
      signupDraft: { companyName: 'Oasis Retail', timezone: 'Africa/Tunis', locale: 'fr' },
    });
    // nothing was created for either of them
    expect(await db.select().from(users)).toHaveLength(1);
  });

  it('only a pending, unexpired invite for the verified address counts', async () => {
    const { company, user } = await owner();
    await invite(company.id, user.id, { expiresAt: new Date(NOW.getTime() - 1) });
    const other = await insertCompany(db, { name: 'Other' });
    await invite(other.id, user.id, { acceptedAt: new Date(NOW.getTime() - DAY) });
    clerk.addUser({ id: 'user_nour', email: 'nour@example.com' });
    expect(await resolveClerkUser(db, 'user_nour', NOW)).toMatchObject({ kind: 'no_user', pendingInvite: null });

    const newest = await invite(other.id, user.id);
    expect(await resolveClerkUser(db, 'user_nour', NOW)).toMatchObject({ pendingInvite: newest.id });
    // the same invite is no use to an unverified address
    clerk.updateUser('user_nour', { emailVerified: false });
    forgetClerkUser('user_nour');
    expect(await resolveClerkUser(db, 'user_nour', NOW)).toMatchObject({ pendingInvite: null });
  });

  it('a member is a viewer, a deactivated one is deactivated, a seller is a seller', async () => {
    const { user, membership } = await member({ clerkUserId: 'user_sam' });
    expect(await resolveClerkUser(db, 'user_sam', NOW)).toMatchObject({
      kind: 'viewer',
      viewer: { userId: user.id, membershipId: membership.id },
    });
    await db.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.id, membership.id));
    expect(await resolveClerkUser(db, 'user_sam', NOW)).toEqual({ kind: 'deactivated' });

    await insertUser(db, { clerkUserId: 'user_seller', email: 'seller@quart.app', isSuperAdmin: true });
    expect(await resolveClerkUser(db, 'user_seller', NOW)).toEqual({ kind: 'super_admin' });
    // the flag wins over a membership: such a user opens neither side as a customer
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, user.id));
    expect(await resolveClerkUser(db, 'user_sam', NOW)).toEqual({ kind: 'super_admin' });
  });

  it('a Clerk account that Clerk no longer knows is no user, with nothing to offer', async () => {
    expect(await resolveClerkUser(db, 'user_gone', NOW)).toEqual({ kind: 'no_user', pendingInvite: null, signupDraft: null });
  });
});

describe('asking Clerk about a user, at most once a minute', () => {
  const asked = () => clerk.calls.filter((c) => c === 'getUser').length;

  it('an unlinked account costs one Backend API call a minute, not one per request', async () => {
    clerk.addUser({ id: 'user_ghost', email: 'ghost@example.com' });
    for (let i = 0; i < 5; i++) expect(await viewerFromClerkUser(db, 'user_ghost', new Date(NOW.getTime() + i * 1000))).toBeNull();
    expect(asked()).toBe(1);
    // an id Clerk doesn't know is remembered too
    await resolveClerkUser(db, 'user_gone', NOW);
    await resolveClerkUser(db, 'user_gone', NOW);
    expect(asked()).toBe(2);
    // after the minute, Clerk is asked again
    await viewerFromClerkUser(db, 'user_ghost', new Date(NOW.getTime() + CLERK_USER_TTL_MS + 1));
    expect(asked()).toBe(3);
  });

  it("the seller's guard reads the authenticator from the same cache", async () => {
    await insertUser(db, { clerkUserId: 'user_seller', email: 'seller@quart.app', isSuperAdmin: true });
    clerk.addUser({ id: 'user_seller', email: 'seller@quart.app', totpEnabled: true });
    clerk.signIn('user_seller', { secondFactorAgeMinutes: 3 });
    expect(await adminFromClerk(db, clerk, NOW)).not.toBeNull();
    expect(await adminFromClerk(db, clerk, new Date(NOW.getTime() + 30_000))).not.toBeNull();
    expect(asked()).toBe(1);
  });

  it('user.updated and user.deleted make Quart forget what it knew', async () => {
    const { user } = await member({ clerkUserId: null, email: 'nour@example.com' });
    clerk.addUser({ id: 'user_nour', email: 'nour@example.com', emailVerified: false });
    expect(await viewerFromClerkUser(db, 'user_nour', NOW)).toBeNull();
    clerk.updateUser('user_nour', { emailVerified: true });
    // still the cached answer, until Clerk says something changed
    expect(await viewerFromClerkUser(db, 'user_nour', NOW)).toBeNull();
    const info = (await clerk.getUser('user_nour'))!;
    await handleClerkEvent(db, { type: 'user.updated', user: info }, NOW);
    expect(await viewerFromClerkUser(db, 'user_nour', NOW)).toMatchObject({ userId: user.id });

    clerk.addUser({ id: 'user_x', email: 'x@example.com' });
    await clerkUser('user_x', NOW, clerk);
    const before = asked();
    await handleClerkEvent(db, { type: 'user.deleted', userId: 'user_x' }, NOW);
    await clerkUser('user_x', NOW, clerk);
    expect(asked()).toBe(before + 1);
  });

  it('keeps a bounded number of users, dropping the oldest', async () => {
    for (let i = 0; i <= CLERK_USER_CACHE_MAX; i++) await clerkUser(`user_${i}`, NOW, clerk);
    const filled = asked();
    expect(filled).toBe(CLERK_USER_CACHE_MAX + 1);
    // the newest are still known; the very first was dropped
    await clerkUser(`user_${CLERK_USER_CACHE_MAX}`, NOW, clerk);
    await clerkUser('user_1', NOW, clerk);
    expect(asked()).toBe(filled);
    await clerkUser('user_0', NOW, clerk);
    expect(asked()).toBe(filled + 1);
  });
});

describe('reading Clerk', () => {
  it('maps a Clerk user (webhook or Backend API JSON) to what Quart reads', () => {
    const json = {
      id: 'user_1',
      first_name: 'Nour',
      last_name: ' Jaziri ',
      primary_email_address_id: 'idn_2',
      email_addresses: [
        { id: 'idn_1', email_address: 'old@example.com', verification: { status: 'verified' } },
        { id: 'idn_2', email_address: 'Nour@Example.com', verification: { status: 'unverified' } },
      ],
      totp_enabled: true,
      unsafe_metadata: { companyName: 'Oasis' },
    };
    expect(userInfoFromJSON(json)).toEqual({
      id: 'user_1',
      primaryEmail: 'Nour@Example.com',
      emailVerified: false,
      name: 'Nour Jaziri',
      totpEnabled: true,
      unsafeMetadata: { companyName: 'Oasis' },
    });
    expect(
      userInfoFromJSON({ ...json, first_name: null, last_name: null, primary_email_address_id: null, unsafe_metadata: null }),
    ).toMatchObject({ primaryEmail: null, emailVerified: false, name: '', unsafeMetadata: {} });
  });

  it("reads the second factor's age from the token's fva claim (-1 is never)", () => {
    expect(secondFactorAge([3, 42])).toBe(42);
    expect(secondFactorAge([3, 0])).toBe(0);
    expect(secondFactorAge([3, -1])).toBeNull();
    expect(secondFactorAge(null)).toBeNull();
    expect(secondFactorAge([3, Number.NaN] as [number, number])).toBeNull();
  });

  it('a sign-up draft needs a company name; unknown or malformed fields are dropped', () => {
    expect(signupDraftFrom({ companyName: 'Oasis', timezone: 'Mars/Base', locale: 'de' })).toEqual({
      companyName: 'Oasis',
      timezone: null,
      locale: null,
    });
    expect(signupDraftFrom({ companyName: '   ' })).toBeNull();
    expect(signupDraftFrom({ companyName: 42 })).toBeNull();
    expect(signupDraftFrom({ companyName: 'x'.repeat(300) })).toBeNull();
    expect(signupDraftFrom({})).toBeNull();
  });
});

describe('the fake seam', () => {
  it('session tokens: only an unexpired one for a listed origin, from a session still open', async () => {
    clerk.addUser({ id: 'user_sara', email: 'sara@example.com' });
    const { sessionId } = clerk.signIn('user_sara');
    const token = clerk.issueSessionToken({ userId: 'user_sara', sessionId, azp: 'quart-auth://app', ttlMs: 60_000 });
    const parties = { authorizedParties: ['quart-auth://app'] };
    expect(await clerk.verifySessionToken(token, parties)).toEqual({ userId: 'user_sara' });
    expect(await clerk.verifySessionToken(token, { authorizedParties: ['http://localhost:3000'] })).toBeNull();
    expect(await clerk.verifySessionToken('garbage', parties)).toBeNull();
    const expired = clerk.issueSessionToken({ userId: 'user_sara', sessionId, azp: 'quart-auth://app', ttlMs: -1 });
    expect(await clerk.verifySessionToken(expired, parties)).toBeNull();
    await clerk.signOut();
    expect(await clerk.verifySessionToken(token, parties)).toBeNull();
  });

  it('no authorized party means no token at all (the live seam: test/clerk-live.test.ts)', async () => {
    const { sessionId } = clerk.signIn('user_sara');
    const token = clerk.issueSessionToken({ userId: 'user_sara', sessionId, azp: 'quart-auth://app' });
    expect(await clerk.verifySessionToken(token, { authorizedParties: [] })).toBeNull();
    expect(await clerk.verifySessionToken(token, { authorizedParties: ['', '  '] })).toBeNull();
    expect(await clerk.verifySessionToken(token, { authorizedParties: [' quart-auth://app '] })).toEqual({ userId: 'user_sara' });
  });

  it("the second factor's age and the accounts Quart creates", async () => {
    clerk.signIn('user_x', { secondFactorAgeMinutes: 30 });
    expect(await clerk.secondFactorAgeMinutes()).toBe(30);
    clerk.signIn('user_x');
    expect(await clerk.secondFactorAgeMinutes()).toBeNull();

    const id = await clerk.createUser({ email: 'Seller@Quart.app', password: 'long-password-1', name: 'Yassine Amri' });
    expect(await clerk.getUser(id)).toMatchObject({ primaryEmail: 'seller@quart.app', emailVerified: true, name: 'Yassine Amri' });
    await expect(clerk.createUser({ email: 'seller@quart.app', password: 'x', name: 'Again' })).rejects.toThrow();
    await clerk.deleteUser(id);
    expect(await clerk.getUser(id)).toBeNull();
    expect(clerk.deletedUsers).toEqual([id]);
  });
});

describe('fake mode (QUART_FAKE_CLERK=1, development only)', () => {
  it('reads the session from its own cookie and knows the seeded fake ids', async () => {
    setClerkForTests(null);
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    const id = fakeClerkIdFor(' Owner@Demo.Quart ');
    expect(id).toBe(fakeClerkIdFor('owner@demo.quart'));
    expect(id).toMatch(/^user_fake_/);
    expect(await getClerk().currentUserId()).toBeNull();
    jar.values.set(FAKE_SESSION_COOKIE, encodeFakeSession({ userId: id, sessionId: 'sess_fake_1', secondFactorAt: null }));
    expect(await getClerk().currentUserId()).toBe(id);
    expect(await getClerk().getUser(id)).toMatchObject({ id, primaryEmail: 'owner@demo.quart', emailVerified: true });
    // a tampered cookie is no session
    jar.values.set(FAKE_SESSION_COOKIE, 'not-a-session');
    expect(await getClerk().currentUserId()).toBeNull();
    // signing out clears the cookie
    jar.values.set(FAKE_SESSION_COOKIE, encodeFakeSession({ userId: id, sessionId: 'sess_fake_1', secondFactorAt: null }));
    await getClerk().signOut();
    expect(jar.deleted).toContain(FAKE_SESSION_COOKIE);
    expect(await getClerk().currentUserId()).toBeNull();
  });

  it('takes its cookie only from a loopback host', async () => {
    setClerkForTests(null);
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    const id = fakeClerkIdFor('owner@demo.quart');
    jar.values.set(FAKE_SESSION_COOKIE, encodeFakeSession({ userId: id, sessionId: 'sess_fake_2', secondFactorAt: null }));
    for (const host of ['localhost:3200', '127.0.0.1:3200', '[::1]:3200', 'localhost']) {
      jar.host = host;
      expect(await getClerk().currentUserId(), host).toBe(id);
    }
    for (const host of ['192.168.56.1:3200', 'quart.example.com', 'localhost.evil.example', '127.0.0.1.nip.io', '']) {
      jar.host = host;
      expect(await getClerk().currentUserId(), host).toBeNull();
    }
  });

  it('knows a loopback host when it sees one', () => {
    expect(['localhost', 'LOCALHOST:3000', '127.0.0.1', '127.0.0.1:3200', '[::1]', '[::1]:3200'].every(isLoopbackHost)).toBe(true);
    expect(['192.168.56.1:3200', '10.0.0.2', 'example.com', 'localhost.example.com', '127.0.0.2', '[::2]', '', null].some(isLoopbackHost)).toBe(false);
  });
});

describe('the start-up checks', () => {
  const keys = () => {
    vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_placeholder');
    vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'pk_test_placeholder');
    vi.stubEnv('CLERK_WEBHOOK_SIGNING_SECRET', 'whsec_cGxhY2Vob2xkZXI=');
  };

  it('production refuses QUART_FAKE_CLERK=1 and a missing CLERK_SECRET_KEY', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    keys();
    vi.stubEnv('QUART_FAKE_CLERK', '');
    expect(clerkMode()).toBe('live');

    vi.stubEnv('QUART_FAKE_CLERK', '1');
    expect(() => clerkMode()).toThrow(/QUART_FAKE_CLERK/);
    // nothing reaches the fake that way either
    setClerkForTests(null);
    expect(() => getClerk()).toThrow(/QUART_FAKE_CLERK/);

    vi.stubEnv('QUART_FAKE_CLERK', '');
    vi.stubEnv('CLERK_SECRET_KEY', '');
    expect(() => clerkMode()).toThrow(/CLERK_SECRET_KEY/);
    keys();
    vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', '');
    expect(() => clerkMode()).toThrow(/NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY/);
    keys();
    vi.stubEnv('CLERK_WEBHOOK_SIGNING_SECRET', ' ');
    expect(() => clerkMode()).toThrow(/CLERK_WEBHOOK_SIGNING_SECRET/);

    // the server refuses to start (instrumentation's register runs before it is ready)
    const { register } = await import('@/instrumentation');
    vi.stubEnv('NEXT_RUNTIME', 'nodejs');
    await expect(register()).rejects.toThrow(/CLERK_WEBHOOK_SIGNING_SECRET/);
    keys();
    await expect(register()).resolves.toBeUndefined();
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    await expect(register()).rejects.toThrow(/QUART_FAKE_CLERK/);
  });

  it('`next build` runs without keys; the server it builds still checks them', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    vi.stubEnv('CLERK_SECRET_KEY', '');
    expect(clerkMode()).toBe('live');
    vi.stubEnv('NEXT_PHASE', '');
    expect(() => clerkMode()).toThrow(/CLERK_SECRET_KEY/);
  });

  it('production refuses fake mode even when NEXT_PHASE says it is building', () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PHASE', 'phase-production-build');
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    expect(() => clerkMode()).toThrow(/QUART_FAKE_CLERK/);
    setClerkForTests(null);
    expect(() => getClerk()).toThrow(/QUART_FAKE_CLERK/);
    // and the fake itself never runs in production, whatever the environment says
    expect(() => fakeModeClerk()).toThrow(/production/);
  });

  it('development: fake mode needs no keys; with neither, a message saying what to set', () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('CLERK_SECRET_KEY', '');
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    expect(clerkMode()).toBe('fake');
    vi.stubEnv('QUART_FAKE_CLERK', 'true');
    expect(() => clerkMode()).toThrow(/QUART_FAKE_CLERK=1/);
    vi.stubEnv('QUART_FAKE_CLERK', '');
    expect(() => clerkMode()).toThrow(/CLERK_SECRET_KEY/);
    keys();
    expect(clerkMode()).toBe('live');
  });

  it('the test suite never reaches the real Clerk', () => {
    setClerkForTests(null);
    keys();
    vi.stubEnv('QUART_FAKE_CLERK', '');
    expect(() => getClerk()).toThrow(/setClerkForTests/);
  });

  it('the request proxy skips Clerk in fake mode, and refuses fake mode in production', async () => {
    const { default: proxy, config } = await import('@/proxy');
    expect(config.matcher.length).toBeGreaterThan(0);
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    const res = await proxy(new NextRequest('http://localhost:3000/today', { headers: { host: 'localhost:3000' } }), {} as NextFetchEvent);
    expect(res?.headers.get('x-middleware-next')).toBe('1');
    // no Host is never loopback, whatever URL Next built for the request (from its own hostname)
    const hostless = await proxy(new NextRequest('http://localhost:3000/today'), {} as NextFetchEvent);
    expect(hostless?.status).toBe(403);
    const hostlessHook = await proxy(new NextRequest('http://localhost:3000/api/clerk/webhook', { method: 'POST', body: '{}' }), {} as NextFetchEvent);
    expect(hostlessHook?.status).toBe(403);
    // nor does X-Forwarded-Host count
    const forwarded = await proxy(
      new NextRequest('http://localhost:3000/today', { headers: { 'x-forwarded-host': 'localhost:3000' } }),
      {} as NextFetchEvent,
    );
    expect(forwarded?.status).toBe(403);
    // fake mode answers loopback only: anyone else on the network gets nothing
    const remote = await proxy(
      new NextRequest('http://192.168.56.1:3200/today', { headers: { host: '192.168.56.1:3200' } }),
      {} as NextFetchEvent,
    );
    expect(remote?.status).toBe(403);
    const local = await proxy(new NextRequest('http://127.0.0.1:3200/today', { headers: { host: '127.0.0.1:3200' } }), {} as NextFetchEvent);
    expect(local?.headers.get('x-middleware-next')).toBe('1');
    vi.stubEnv('NODE_ENV', 'production');
    keys();
    await expect(
      proxy(new NextRequest('http://localhost:3000/today', { headers: { host: 'localhost:3000' } }), {} as NextFetchEvent),
    ).rejects.toThrow(/QUART_FAKE_CLERK/);
  });
});
