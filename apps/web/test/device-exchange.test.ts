/**
 * The desktop's sign-in (Plan 3C Task 5, spec §4.2): `POST /api/v1/auth/device-exchange` trades
 * the short-lived Clerk session token the sign-in window got for a Quart device key and `me`,
 * exactly what `device-login` returned. Everything runs against the fake seam: the suite never
 * calls Clerk. Pinned here: no usable Quart user gets a documented code, never a 500; an expired,
 * wrong-azp, replayed-after-sign-out or garbage token is 401; a device key outlives the Clerk
 * session. So is the dev-only key route `simulate:device` uses.
 */
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DESKTOP_ORIGIN, type BlockUpload, type DeviceLoginResponse, type MeResponse } from '@quart/shared';
import { POST as devKeyPOST } from '@/app/api/dev/device-key/route';
import { POST as exchangePOST } from '@/app/api/v1/auth/device-exchange/route';
import { POST as blocksPOST } from '@/app/api/v1/blocks/route';
import { PUT as entryPUT } from '@/app/api/v1/entries/[id]/route';
import { GET as meGET } from '@/app/api/v1/me/route';
import { setClerkForTests } from '@/server/auth/clerk';
import { createFakeClerk, type FakeClerk } from '@/server/auth/clerk-fake';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { auditLog, companies, invites, memberships, projects, sessions, users } from '@/server/db/schema';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';

const ORIGIN = 'quart-auth://app';
const DEVICE = { deviceName: 'Sara laptop', platform: 'windows' } as const;
const TEN_MIN = 600_000;

let db: Db;
let clerk: FakeClerk;
beforeEach(async () => {
  db = await createTestDb();
  setDbForTests(db);
  clerk = createFakeClerk();
  setClerkForTests(clerk);
});
afterEach(async () => {
  setClerkForTests(null);
  resetDbForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await closeDb(db);
});

const exchange = (body: unknown, raw?: string) =>
  exchangePOST(
    new Request('http://localhost/api/v1/auth/device-exchange', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw ?? JSON.stringify(body),
    }),
  );

const withKey = (method: string, path: string, token: string, body?: unknown) =>
  new Request(`http://localhost/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function expectError(res: Response, status: number, error: string) {
  expect(res.status, error).toBe(status);
  expect(await res.json()).toEqual({ error });
}

/** Sara's Clerk account, and nothing in Quart. */
const saraInClerk = () => clerk.addUser({ id: 'user_sara', email: 'sara@example.com', name: 'Sara Mansour' });

/** Sara: a Clerk account, and a member of Atlas linked to it (unless `linked: false`). */
async function sara(opts: { linked?: boolean; status?: 'active' | 'deactivated' } = {}) {
  const account = saraInClerk();
  const company = await insertCompany(db, { name: 'Atlas' });
  const user = await insertUser(db, {
    email: 'sara@example.com',
    name: 'Sara',
    clerkUserId: opts.linked === false ? null : account.id,
  });
  const membership = await insertMembership(db, company.id, user.id, 'employee', opts.status ?? 'active');
  const [project] = await db.insert(projects).values({ companyId: company.id, name: 'Website' }).returning();
  return { account, company, user, membership, project: project! };
}

/** A Clerk session token for `userId`, as the sign-in window hands it over. */
function tokenFor(userId: string, opts: { sessionId?: string; azp?: string; ttlMs?: number } = {}) {
  const sessionId = opts.sessionId ?? `sess_${randomUUID()}`;
  return { sessionId, token: clerk.issueSessionToken({ userId, sessionId, azp: opts.azp ?? ORIGIN, ttlMs: opts.ttlMs }) };
}

const keyCount = async () => (await db.select().from(sessions)).length;

describe('POST /api/v1/auth/device-exchange', () => {
  it('a valid Clerk token for a member returns a device key and me', async () => {
    const { user, membership, company, project } = await sara();
    const { token: clerkToken } = tokenFor('user_sara');

    const res = await exchange({ clerkToken, ...DEVICE });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DeviceLoginResponse;
    expect(Object.keys(body).sort()).toEqual(['me', 'token']);
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // the Clerk token is never the key, nor stored
    expect(body.token).not.toBe(clerkToken);
    expect(body.me).toMatchObject({
      user: { id: user.id, name: 'Sara', email: 'sara@example.com', locale: 'fr' },
      membership: { id: membership.id, role: 'employee' },
      company: { id: company.id, name: 'Atlas', status: 'active' },
      projects: [{ id: project.id, name: 'Website', tasks: [] }],
    });

    const [key] = await db.select().from(sessions);
    expect(key).toMatchObject({ userId: user.id, kind: 'device', deviceName: 'Sara laptop', platform: 'windows' });
    expect(key!.tokenHash).toBe(createHash('sha256').update(body.token).digest('hex'));
    expect(key!.tokenHash).not.toBe(createHash('sha256').update(clerkToken).digest('hex'));

    // the key works on the device API, and `me` is the same one
    const me = await meGET(withKey('GET', '/me', body.token));
    expect(me.status).toBe(200);
    expect((await me.json()) as MeResponse).toEqual(body.me);
    // the token was checked for the desktop's origin
    expect(clerk.calls).toContain('verifySessionToken');
  });

  it('links an unlinked member by their verified Clerk address, once', async () => {
    const { user } = await sara({ linked: false });
    const res = await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE });
    expect(res.status).toBe(200);
    const [row] = await db.select({ clerkUserId: users.clerkUserId }).from(users).where(eq(users.id, user.id));
    expect(row!.clerkUserId).toBe('user_sara');
    expect(await db.select().from(auditLog).where(eq(auditLog.action, 'user.clerk_linked'))).toHaveLength(1);
    // a second sign-in finds the link
    expect((await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE })).status).toBe(200);
    expect(await db.select().from(auditLog).where(eq(auditLog.action, 'user.clerk_linked'))).toHaveLength(1);
  });

  it('expired, wrong-azp, garbage token → 401', async () => {
    await sara();
    const refused = [
      // expired a moment ago
      tokenFor('user_sara', { ttlMs: -1 }).token,
      // a token the web app's own pages got (another origin), and one for another custom scheme
      tokenFor('user_sara', { azp: 'http://localhost:3000' }).token,
      tokenFor('user_sara', { azp: 'quart-auth://other' }).token,
      tokenFor('user_sara', { azp: '' }).token,
      // garbage, and something that looks like a Clerk JWT but was never issued
      'garbage',
      'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyX3NhcmEiLCJzaWQiOiJzZXNzXzEiLCJhenAiOiJxdWFydC1hdXRoOi8vYXBwIn0.c2ln',
      'Bearer x',
    ];
    for (const clerkToken of refused) await expectError(await exchange({ clerkToken, ...DEVICE }), 401, 'unauthorized');
    expect(await keyCount()).toBe(0);
  });

  it('a token whose Clerk session has ended → 401', async () => {
    await sara();
    const { token, sessionId } = tokenFor('user_sara', { ttlMs: 60_000 });
    // signed out (or ended by a password reset elsewhere) within the token's minute
    clerk.endSession(sessionId);
    await expectError(await exchange({ clerkToken: token, ...DEVICE }), 401, 'unauthorized');
    expect(await keyCount()).toBe(0);
  });

  it('the authorized party is QUART_DESKTOP_ORIGIN (default quart-auth://app)', async () => {
    await sara();
    expect(DEFAULT_DESKTOP_ORIGIN).toBe('quart-auth://app');
    vi.stubEnv('QUART_DESKTOP_ORIGIN', 'quart-auth://custom');
    await expectError(await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE }), 401, 'unauthorized');
    const custom = tokenFor('user_sara', { azp: 'quart-auth://custom' }).token;
    expect((await exchange({ clerkToken: custom, ...DEVICE })).status).toBe(200);
    // blank means the default, never "any origin"
    vi.stubEnv('QUART_DESKTOP_ORIGIN', '   ');
    expect((await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE })).status).toBe(200);
    await expectError(await exchange({ clerkToken: tokenFor('user_sara', { azp: 'quart-auth://custom' }).token, ...DEVICE }), 401, 'unauthorized');
  });

  it('a deactivated member → 401; suspended company → 403 company_suspended; a seller → 401', async () => {
    // deactivated
    const { company, membership } = await sara({ status: 'deactivated' });
    await expectError(await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE }), 401, 'account_deactivated');

    // suspended (active member)
    await db.update(memberships).set({ status: 'active' }).where(eq(memberships.id, membership.id));
    await db.update(companies).set({ status: 'suspended', statusChangedAt: new Date() }).where(eq(companies.id, company.id));
    await expectError(await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE }), 403, 'company_suspended');

    // a seller: a super-admin with no membership, linked to their Clerk account
    const seller = clerk.addUser({ id: 'user_seller', email: 'seller@quart.app', totpEnabled: true });
    await insertUser(db, { email: 'seller@quart.app', isSuperAdmin: true, clerkUserId: seller.id });
    await expectError(await exchange({ clerkToken: tokenFor(seller.id).token, ...DEVICE }), 401, 'seller_account');

    expect(await keyCount()).toBe(0);
  });

  it('a super-admin flag on a member is a seller too: no key', async () => {
    const { user } = await sara();
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, user.id));
    await expectError(await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE }), 401, 'seller_account');
    expect(await keyCount()).toBe(0);
  });

  it('a Clerk account with no usable Quart user → 401 account_incomplete (a pending invite too)', async () => {
    // an interrupted sign-up: Clerk has the account, Quart nothing
    saraInClerk();
    await expectError(await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE }), 401, 'account_incomplete');

    // invited, not accepted yet
    const company = await insertCompany(db, { name: 'Atlas' });
    const owner = await insertUser(db, { email: 'owner@atlas.example' });
    await insertMembership(db, company.id, owner.id, 'owner');
    await db.insert(invites).values({
      companyId: company.id,
      email: 'sara@example.com',
      role: 'employee',
      tokenHash: 'invite-hash',
      invitedByUserId: owner.id,
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await expectError(await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE }), 401, 'account_incomplete');

    // a Quart user with no company (linked), and an unverified address that matches nobody's link
    const loner = clerk.addUser({ id: 'user_loner', email: 'loner@example.com' });
    await insertUser(db, { email: 'loner@example.com', clerkUserId: loner.id });
    await expectError(await exchange({ clerkToken: tokenFor(loner.id).token, ...DEVICE }), 401, 'account_incomplete');
    const unverified = clerk.addUser({ id: 'user_unverified', email: 'owner@atlas.example', emailVerified: false });
    await expectError(await exchange({ clerkToken: tokenFor(unverified.id).token, ...DEVICE }), 401, 'account_incomplete');
    // a Clerk account Clerk no longer has (deleted after the token was minted)
    const gone = tokenFor('user_deleted').token;
    await expectError(await exchange({ clerkToken: gone, ...DEVICE }), 401, 'account_incomplete');

    expect(await keyCount()).toBe(0);
  });

  it('a read-only company still signs in (only its writes are refused)', async () => {
    const { company } = await sara();
    await db
      .update(companies)
      .set({ status: 'read_only', statusChangedAt: new Date(), frozenSince: new Date() })
      .where(eq(companies.id, company.id));
    const res = await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE });
    expect(res.status).toBe(200);
    expect(((await res.json()) as DeviceLoginResponse).me.company.status).toBe('read_only');
  });

  it('the body is checked before Clerk is asked: 422 validation', async () => {
    await sara();
    const clerkToken = tokenFor('user_sara').token;
    const bad: unknown[] = [
      {},
      { ...DEVICE },
      { clerkToken: '', ...DEVICE },
      { clerkToken: 42, ...DEVICE },
      { clerkToken: 'x'.repeat(8193), ...DEVICE },
      { clerkToken, deviceName: '   ', platform: 'windows' },
      { clerkToken, deviceName: 'x'.repeat(121), platform: 'windows' },
      { clerkToken, deviceName: 'PC', platform: 'linux' },
      { clerkToken, platform: 'windows' },
      // the old password sign-in's body
      { email: 'sara@example.com', password: 'demo-password-1', ...DEVICE },
    ];
    for (const body of bad) await expectError(await exchange(body), 422, 'validation');
    await expectError(await exchange(undefined, '{"clerkToken":'), 422, 'validation');
    await expectError(await exchange(undefined, ''), 422, 'validation');
    expect(clerk.calls).not.toContain('verifySessionToken');
    expect(await keyCount()).toBe(0);
    // and the token was not spent by the refusals
    expect((await exchange({ clerkToken, ...DEVICE })).status).toBe(200);
  });

  it('Clerk not answering is 503 clerk_unavailable, not a 500, and nothing is issued', async () => {
    await sara();
    const clerkToken = tokenFor('user_sara').token;
    vi.spyOn(clerk, 'verifySessionToken').mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expectError(await exchange({ clerkToken, ...DEVICE }), 503, 'clerk_unavailable');
    expect(errors).toHaveBeenCalledTimes(1);
    expect(await keyCount()).toBe(0);
  });

  it("Clerk refusing the account lookup (an unlinked member, Clerk rate-limited) is 503 too; Quart's own failures stay 500", async () => {
    await sara({ linked: false });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    // what @clerk/backend throws for a Backend API refusal (ClerkAPIResponseError: clerkError, status, errors)
    const rateLimited = Object.assign(new Error('Too Many Requests'), {
      clerkError: true,
      status: 429,
      errors: [{ code: 'too_many_requests' }],
    });
    vi.spyOn(clerk, 'getUser').mockRejectedValueOnce(rateLimited);
    await expectError(await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE }), 503, 'clerk_unavailable');
    expect(String(errors.mock.calls.at(-1)?.[0])).toContain('status 429, too_many_requests');

    vi.spyOn(clerk, 'getUser').mockRejectedValueOnce(new TypeError('x is undefined'));
    await expectError(await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE }), 500, 'internal');
    expect(await keyCount()).toBe(0);
    // and once Clerk answers, the member signs in
    expect((await exchange({ clerkToken: tokenFor('user_sara').token, ...DEVICE })).status).toBe(200);
  });

  it('the Clerk token is never logged, whatever happens', async () => {
    const logged: unknown[][] = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args));
    }
    const { user, company } = await sara();
    const tokens: string[] = [];
    const run = async (clerkToken: string, extra: object = DEVICE) => {
      tokens.push(clerkToken);
      return exchange({ clerkToken, ...extra });
    };
    await run(tokenFor('user_sara').token);
    await run(tokenFor('user_sara', { ttlMs: -1 }).token);
    await run(tokenFor('user_sara', { azp: 'http://localhost:3000' }).token);
    await run(`garbage-${randomUUID()}`);
    await run(tokenFor('user_sara').token, { deviceName: '', platform: 'windows' });
    const ended = tokenFor('user_sara');
    clerk.endSession(ended.sessionId);
    await run(ended.token);
    vi.spyOn(clerk, 'verifySessionToken').mockRejectedValueOnce(new Error('fetch failed'));
    await run(tokenFor('user_sara').token);
    await db.update(companies).set({ status: 'suspended', statusChangedAt: new Date() }).where(eq(companies.id, company.id));
    await run(tokenFor('user_sara').token);
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, user.id));
    await run(tokenFor('user_sara').token);
    // a database failure (a 500 the route logs) carries no token either
    vi.spyOn(db, 'select').mockImplementationOnce(() => {
      throw new Error('connection lost');
    });
    await run(tokenFor('user_sara').token);

    const text = JSON.stringify(logged.map((args) => args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : a))));
    for (const token of tokens) expect(text).not.toContain(token);
  });
});

describe('offline-first: the device key outlives the Clerk session', () => {
  it('a device key keeps working after the Clerk session ends (offline-first)', async () => {
    const { project } = await sara();
    const { token: clerkToken, sessionId } = tokenFor('user_sara', { ttlMs: 60_000 });
    const res = await exchange({ clerkToken, ...DEVICE });
    const { token: key } = (await res.json()) as DeviceLoginResponse;

    // the person signs out of Clerk (the sign-in window's session ends); the token is dead…
    clerk.endSession(sessionId);
    await expectError(await exchange({ clerkToken, ...DEVICE }), 401, 'unauthorized');

    // …but the device key still syncs: me, an entry, a block
    expect((await meGET(withKey('GET', '/me', key))).status).toBe(200);
    const startMs = Math.floor((Date.now() - 30 * 60_000) / TEN_MIN) * TEN_MIN;
    const id = randomUUID();
    const put = await entryPUT(
      withKey('PUT', `/entries/${id}`, key, {
        projectId: project.id,
        taskId: null,
        startedAt: new Date(startMs).toISOString(),
        endedAt: null,
        source: 'desktop',
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(put.status).toBe(200);
    const block: BlockUpload = {
      entryId: id,
      blockStart: new Date(startMs).toISOString(),
      trackedSeconds: 600,
      activeSeconds: 480,
      keyboardSeconds: 200,
      mouseSeconds: 400,
      idleSeconds: 0,
      apps: [],
    };
    const blocks = await blocksPOST(withKey('POST', '/blocks', key, { blocks: [block] }));
    expect(await blocks.json()).toEqual({ accepted: 1, rejected: [] });
    // Clerk was never asked about the key
    expect(clerk.calls.filter((c) => c === 'verifySessionToken')).toHaveLength(2);
  });
});

/* ---------- the dev-only key route (simulate:device) ---------- */

describe('POST /api/dev/device-key', () => {
  const post = (body: object, host = '127.0.0.1:3200') =>
    devKeyPOST(
      new NextRequest(`http://${host}/api/dev/device-key`, {
        method: 'POST',
        headers: { host, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  const body = { email: 'sara@example.com', ...DEVICE };

  it('the dev device-key route refuses outside development and fake mode', async () => {
    await sara();
    const refusedWith = async () => (await post(body)).status;
    // the test runner itself (NODE_ENV=test), even in fake mode
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    expect(await refusedWith()).toBe(404);
    // production, whatever else is set
    vi.stubEnv('NODE_ENV', 'production');
    expect(await refusedWith()).toBe(404);
    // development without fake mode (the real Clerk's keys, or none)
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('QUART_FAKE_CLERK', '');
    expect(await refusedWith()).toBe(404);
    vi.stubEnv('NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'pk_test_x');
    vi.stubEnv('CLERK_SECRET_KEY', 'sk_test_x');
    expect(await refusedWith()).toBe(404);
    // development in fake mode, from another machine
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    expect((await post(body, '192.168.56.1:3200')).status).toBe(404);
    expect((await post(body, 'localhost.evil.example')).status).toBe(404);
    expect(await keyCount()).toBe(0);
    // and only then
    expect((await post(body)).status).toBe(200);
    expect(await keyCount()).toBe(1);
  });

  it('a 404 is a plain "Not found", as if the route did not exist', async () => {
    const res = await post(body);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('Not found');
  });

  it('in fake mode: a key for a Quart user by address, no password and no Clerk token', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    const { user } = await sara();
    const res = await post({ email: ' Sara@Example.com ', ...DEVICE });
    expect(res.status).toBe(200);
    const { token, me } = (await res.json()) as DeviceLoginResponse;
    expect(me.user.id).toBe(user.id);
    expect((await meGET(withKey('GET', '/me', token))).status).toBe(200);
    expect(await db.select().from(sessions)).toMatchObject([{ kind: 'device', deviceName: 'Sara laptop', platform: 'windows' }]);
    expect(clerk.calls).toEqual([]);
  });

  it('in fake mode: the device rules still apply (unknown, deactivated, suspended, bad body)', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    const { company, membership } = await sara();
    await expectError(await post({ ...body, email: 'nobody@example.com' }), 401, 'unauthorized');
    await expectError(await post({ ...body, platform: 'linux' }), 422, 'validation');
    await expectError(await post({ ...DEVICE }), 422, 'validation');
    await db.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.id, membership.id));
    await expectError(await post(body), 401, 'unauthorized');
    await db.update(memberships).set({ status: 'active' }).where(eq(memberships.id, membership.id));
    await db.update(companies).set({ status: 'suspended', statusChangedAt: new Date() }).where(eq(companies.id, company.id));
    await expectError(await post(body), 403, 'company_suspended');
    expect(await keyCount()).toBe(0);
  });
});
