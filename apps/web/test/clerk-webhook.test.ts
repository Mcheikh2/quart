/**
 * `POST /api/clerk/webhook` (spec §4.3): Clerk tells Quart when an account changes or goes away.
 * Requests are signed the way Clerk signs them (Svix / Standard Webhooks: HMAC-SHA256 over
 * `id.timestamp.body`); anything else is a 400 with nothing written. `user.updated` syncs the
 * verified primary email and the name; `user.deleted` deactivates, revokes the device keys,
 * anonymises and unlinks, except that a company's last active owner keeps their membership.
 */
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/clerk/webhook/route';
import { setClerkForTests } from '@/server/auth/clerk';
import { createFakeClerk, type FakeClerk } from '@/server/auth/clerk-fake';
import { userInfoFromJSON } from '@/server/auth/clerk-types';
import { createSession } from '@/server/auth/sessions';
import { viewerFromToken } from '@/server/auth/viewer';
import { DELETED_NAME } from '@/server/clerk-webhooks';
import { resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { auditLog, memberships, projects, sessions, teamManagers, teams, timeEntries, users } from '@/server/db/schema';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';
import { recordingDb } from './helpers/recording-db';

const NOW = new Date('2026-11-12T10:00:00Z');
const isWrite = (q: string) => /^(insert|update|delete|alter|create|drop|truncate)\b/i.test(q);

let rec: Awaited<ReturnType<typeof recordingDb>>;
let db: Db;
let clerk: FakeClerk;
beforeEach(async () => {
  // the route reads the clock itself: only Date is faked (PGlite keeps its timers)
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  rec = await recordingDb();
  db = rec.db;
  setDbForTests(db);
  clerk = createFakeClerk({ now: () => NOW });
  setClerkForTests(clerk);
});
afterEach(async () => {
  vi.useRealTimers();
  setClerkForTests(null);
  resetDbForTests();
  await rec.close();
});

/** A Clerk user as its webhooks carry it (the fields Quart reads, and a few it doesn't). */
function userJSON(over: { id?: string; first?: string | null; last?: string | null; email?: string; verified?: boolean } = {}) {
  return {
    object: 'user',
    id: over.id ?? 'user_sara',
    first_name: over.first === undefined ? 'Sara' : over.first,
    last_name: over.last === undefined ? 'Ben Ali' : over.last,
    image_url: 'https://img.clerk.com/x',
    primary_email_address_id: 'idn_1',
    email_addresses: [
      {
        object: 'email_address',
        id: 'idn_1',
        email_address: over.email ?? 'sara@example.com',
        verification: { status: over.verified === false ? 'unverified' : 'verified', strategy: 'email_code' },
        linked_to: [],
      },
    ],
    totp_enabled: false,
    two_factor_enabled: false,
    unsafe_metadata: {},
    public_metadata: {},
    created_at: 1794000000000,
    updated_at: 1794500000000,
  };
}
const event = (type: string, data: object) => ({ type, object: 'event', data, timestamp: NOW.getTime(), instance_id: 'ins_1' });
const deliver = (payload: object, opts?: Parameters<FakeClerk['signWebhook']>[1]) => POST(clerk.signWebhook(payload, opts));

/** Sara, an employee of Atlas linked to `user_sara`, with a device key and a running timer. */
async function sara(role: 'owner' | 'employee' = 'employee') {
  const company = await insertCompany(db, { name: 'Atlas' });
  const user = await insertUser(db, { clerkUserId: 'user_sara', email: 'sara@example.com', name: 'Sara' });
  const membership = await insertMembership(db, company.id, user.id, role);
  const device = await createSession(db, user.id, { kind: 'device', deviceName: 'Sara PC', platform: 'windows', now: NOW });
  const [project] = await db.insert(projects).values({ companyId: company.id, name: 'Website' }).returning();
  await db.insert(timeEntries).values({
    companyId: company.id,
    membershipId: membership.id,
    projectId: project!.id,
    source: 'desktop',
    workDay: '2026-11-12',
    startedAt: new Date(NOW.getTime() - 3_600_000),
  });
  rec.log.length = 0;
  return { company, user, membership, device };
}

const userRow = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0]!;

describe('the signature', () => {
  it('webhook: bad signature → 400 and nothing written', async () => {
    const { user } = await sara();
    const deleted = event('user.deleted', { object: 'user', id: 'user_sara', deleted: true });
    const signed = clerk.signWebhook(deleted);
    const body = await signed.clone().text();
    const headers = Object.fromEntries(signed.headers.entries());
    const post = (h: Record<string, string>, b = body) =>
      POST(new Request('http://localhost:3000/api/clerk/webhook', { method: 'POST', headers: h, body: b }));

    const bad = [
      // no signature at all
      await post({ 'content-type': 'application/json' }),
      // signed with another secret
      await deliver(deleted, { secret: 'whsec_' + Buffer.from('someone-else-secret').toString('base64') }),
      // the body changed after signing
      await post(headers, body.replace('user_sara', 'user_xxxx')),
      // a signature from long ago (a replayed delivery)
      await deliver(deleted, { timestamp: new Date(NOW.getTime() - 10 * 60_000) }),
      // a signature that isn't one
      await post({ ...headers, 'svix-signature': 'v1,bm90LWEtc2lnbmF0dXJl' }),
    ];
    for (const res of bad) {
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_signature' });
    }
    expect(rec.log.filter(isWrite)).toEqual([]);
    expect(await userRow(user.id)).toMatchObject({ clerkUserId: 'user_sara', name: 'Sara' });

    // the same request, untouched, goes through
    expect((await post(headers)).status).toBe(200);
  });

  it('unknown event types are acknowledged with 200 and change nothing', async () => {
    await sara();
    for (const type of ['session.ended', 'session.revoked', 'user.created', 'email.created', 'organization.created']) {
      const res = await deliver(event(type, { object: 'thing', id: 'x_1' }));
      expect(res.status).toBe(200);
    }
    expect(rec.log.filter(isWrite)).toEqual([]);
  });
});

describe('user.updated', () => {
  /** What Clerk holds now for a user (the handler reads it back; the event only names the user). */
  const inClerk = (json: ReturnType<typeof userJSON>) => {
    clerk.users.set(json.id, userInfoFromJSON(json));
  };
  /** Clerk's state changes, then Clerk says so. */
  const update = (json: ReturnType<typeof userJSON>) => {
    inClerk(json);
    return deliver(event('user.updated', json));
  };

  it('user.updated syncs email and name', async () => {
    const { user } = await sara();
    const res = await update(userJSON({ first: 'Sara', last: 'Trabelsi', email: 'Sara.Trabelsi@Atlas.TN' }));
    expect(res.status).toBe(200);
    expect(await userRow(user.id)).toMatchObject({ name: 'Sara Trabelsi', email: 'sara.trabelsi@atlas.tn', clerkUserId: 'user_sara' });
    // the same delivery again changes nothing more
    rec.log.length = 0;
    expect((await update(userJSON({ first: 'Sara', last: 'Trabelsi', email: 'sara.trabelsi@atlas.tn' }))).status).toBe(200);
    expect(rec.log.filter(isWrite)).toEqual([]);
  });

  it('applies what Clerk holds now, so an old event delivered late changes nothing back', async () => {
    const { user } = await sara();
    const b = userJSON({ email: 'b@atlas.tn', first: 'Sara', last: 'B.' });
    const c = userJSON({ email: 'c@atlas.tn', first: 'Sara', last: 'C.' });
    // Sara moved to b, then to c; Clerk delivers c first and retries b later
    inClerk(c);
    await deliver(event('user.updated', c));
    expect(await userRow(user.id)).toMatchObject({ email: 'c@atlas.tn', name: 'Sara C.' });
    rec.log.length = 0;
    expect((await deliver(event('user.updated', b))).status).toBe(200);
    expect(await userRow(user.id)).toMatchObject({ email: 'c@atlas.tn', name: 'Sara C.' });
    expect(rec.log.filter(isWrite)).toEqual([]);
    // the other way round too: b's event, arriving when Clerk already holds c, writes c
    await db.update(users).set({ email: 'sara@example.com', name: 'Sara' }).where(eq(users.id, user.id));
    await deliver(event('user.updated', b));
    expect(await userRow(user.id)).toMatchObject({ email: 'c@atlas.tn', name: 'Sara C.' });
  });

  it('keeps the address when the new one is unverified or already someone else’s, and never blanks the name', async () => {
    const { user } = await sara();
    await insertUser(db, { email: 'taken@example.com' });
    await update(userJSON({ email: 'new@example.com', verified: false, first: 'Sara', last: 'B.' }));
    expect(await userRow(user.id)).toMatchObject({ email: 'sara@example.com', name: 'Sara B.' });
    await update(userJSON({ email: 'taken@example.com', first: 'Sara', last: 'C.' }));
    expect(await userRow(user.id)).toMatchObject({ email: 'sara@example.com', name: 'Sara C.' });
    await update(userJSON({ first: null, last: '  ' }));
    expect(await userRow(user.id)).toMatchObject({ name: 'Sara C.' });
  });

  it('for a Clerk account linked to nobody, writes nothing and asks Clerk nothing', async () => {
    await sara();
    clerk.calls.length = 0;
    const res = await update(userJSON({ id: 'user_stranger', email: 'stranger@example.com' }));
    expect(res.status).toBe(200);
    expect(rec.log.filter(isWrite)).toEqual([]);
    expect(clerk.calls).not.toContain('getUser');
  });

  it('for a user Clerk no longer has, writes nothing (user.deleted does the rest)', async () => {
    const { user } = await sara();
    // the event is genuine, but the account is gone by the time it is handled
    expect((await deliver(event('user.updated', userJSON({ email: 'late@atlas.tn' })))).status).toBe(200);
    expect(rec.log.filter(isWrite)).toEqual([]);
    expect(await userRow(user.id)).toMatchObject({ email: 'sara@example.com', name: 'Sara' });
  });
});

describe('user.deleted', () => {
  const deleted = (id = 'user_sara') => event('user.deleted', { object: 'user', id, deleted: true });

  it('user.deleted deactivates, revokes device keys, anonymises, clears clerk_user_id', async () => {
    const { user, membership, device, company } = await sara();
    const team = (await db.insert(teams).values({ companyId: company.id, name: 'Ops' }).returning())[0]!;
    await db.insert(teamManagers).values({ teamId: team.id, membershipId: membership.id, companyId: company.id });
    // someone else's device key stays
    const other = await insertUser(db, { email: 'hedi@example.com' });
    await insertMembership(db, company.id, other.id);
    const hedi = await createSession(db, other.id, { kind: 'device', now: NOW });

    const res = await deliver(deleted());
    expect(res.status).toBe(200);

    const row = await userRow(user.id);
    expect(row).toMatchObject({ clerkUserId: null, name: DELETED_NAME, isSuperAdmin: false });
    expect(row.email).not.toBe('sara@example.com');
    // the address is free again: a new account may use it
    await insertUser(db, { email: 'sara@example.com' });
    expect((await db.select().from(memberships).where(eq(memberships.id, membership.id)))[0]!.status).toBe('deactivated');
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toEqual([]);
    expect(await viewerFromToken(db, device.token, NOW)).toBeNull();
    expect(await viewerFromToken(db, hedi.token, NOW)).not.toBeNull();
    // the running timer is closed, as deactivating a member closes it; no team is managed any more
    const [entry] = await db.select().from(timeEntries).where(eq(timeEntries.membershipId, membership.id));
    expect(entry!.endedAt).toEqual(NOW);
    expect(await db.select().from(teamManagers)).toEqual([]);
    const audits = await db.select().from(auditLog).where(eq(auditLog.action, 'user.account_deleted'));
    expect(audits).toMatchObject([
      { companyId: company.id, actorUserId: null, targetType: 'user', targetId: user.id, meta: { membershipId: membership.id } },
    ]);

    // Clerk retries: the second delivery finds nobody linked and writes nothing
    rec.log.length = 0;
    expect((await deliver(deleted())).status).toBe(200);
    expect(rec.log.filter(isWrite)).toEqual([]);
  });

  it('user.deleted of the last active owner keeps the owner membership and audits company.owner_account_deleted', async () => {
    const { user, membership, device, company } = await sara('owner');
    // a deactivated owner doesn't count as another owner
    const former = await insertUser(db, { email: 'former@example.com' });
    await insertMembership(db, company.id, former.id, 'owner', 'deactivated');

    expect((await deliver(deleted())).status).toBe(200);

    expect((await db.select().from(memberships).where(eq(memberships.id, membership.id)))[0]).toMatchObject({
      role: 'owner',
      status: 'active',
    });
    // the keys and the link go; the name and address stay, so the owner can come back through a
    // new Clerk account with the same verified address (linking, spec §5.2)
    expect(await viewerFromToken(db, device.token, NOW)).toBeNull();
    expect(await userRow(user.id)).toMatchObject({ clerkUserId: null, name: 'Sara', email: 'sara@example.com' });
    const audits = await db.select().from(auditLog);
    expect(audits.map((a) => a.action)).toEqual(['company.owner_account_deleted']);
    expect(audits[0]).toMatchObject({ companyId: company.id, actorUserId: null, targetType: 'company', targetId: company.id, meta: { userId: user.id } });
  });

  it('an owner with another active owner beside them is deactivated like anyone', async () => {
    const { membership, company } = await sara('owner');
    const second = await insertUser(db, { email: 'co-owner@example.com' });
    await insertMembership(db, company.id, second.id, 'owner');
    await deliver(deleted());
    expect((await db.select().from(memberships).where(eq(memberships.id, membership.id)))[0]!.status).toBe('deactivated');
    expect((await db.select().from(auditLog)).map((a) => a.action)).toEqual(['user.account_deleted']);
  });

  it("a seller's deleted account is unlinked, anonymised and no seller any more", async () => {
    const seller = await insertUser(db, { clerkUserId: 'user_seller', email: 'seller@quart.app', isSuperAdmin: true });
    await deliver(deleted('user_seller'));
    expect(await userRow(seller.id)).toMatchObject({ clerkUserId: null, isSuperAdmin: false, name: DELETED_NAME });
    expect(await db.select().from(auditLog)).toMatchObject([{ action: 'user.account_deleted', companyId: null, targetId: seller.id }]);
  });

  it('a user.deleted without an id, or for nobody Quart knows, writes nothing', async () => {
    await sara();
    expect((await deliver(event('user.deleted', { object: 'user', deleted: true }))).status).toBe(200);
    expect((await deliver(deleted('user_nobody'))).status).toBe(200);
    expect(rec.log.filter(isWrite)).toEqual([]);
  });
});
