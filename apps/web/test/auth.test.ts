import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '@/server/auth/password';
import { createSession, loginWithPassword, revokeSession } from '@/server/auth/sessions';
import { viewerFromToken } from '@/server/auth/viewer';
import { AppError, SESSION_COOKIE } from '@/server/errors';
import { closeDb, type Db } from '@/server/db/client';
import { companies, memberships, sessions } from '@/server/db/schema';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';

const T0 = new Date('2026-11-07T10:00:00Z');
const DAY = 86_400_000;

describe('auth', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(() => closeDb(db));

  async function setup(userOver: Parameters<typeof insertUser>[1] = {}) {
    const company = await insertCompany(db, { timezone: 'Africa/Tunis' });
    const user = await insertUser(db, userOver);
    const membership = await insertMembership(db, company.id, user.id, 'manager');
    return { company, user, membership };
  }

  it('hash roundtrip', async () => {
    const h = await hashPassword('s3cret-Pass');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(h, 's3cret-Pass')).toBe(true);
    expect(await verifyPassword(h, 'wrong')).toBe(false);
  });

  it('verifyPassword returns false for a malformed hash', async () => {
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
  });

  it('session token stored hashed', async () => {
    const { user } = await setup();
    const { token } = await createSession(db, user.id, { kind: 'web', now: T0 });
    const rows = await db.select().from(sessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).not.toBe(token);
    expect(rows[0]!.tokenHash).toHaveLength(64);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('session lifetimes: 30 days web, 180 days device', async () => {
    const { user } = await setup();
    const w = await createSession(db, user.id, { kind: 'web', now: T0 });
    const d = await createSession(db, user.id, {
      kind: 'device',
      deviceName: 'PC',
      platform: 'win',
      now: T0,
    });
    expect(w.expiresAt.getTime()).toBe(T0.getTime() + 30 * DAY);
    expect(d.expiresAt.getTime()).toBe(T0.getTime() + 180 * DAY);
  });

  it('viewer from session', async () => {
    const { user, company, membership } = await setup({
      name: 'Sam',
      locale: 'en',
      timezone: null,
    });
    const { token } = await createSession(db, user.id, { kind: 'web', now: T0 });
    const v = await viewerFromToken(db, token, T0);
    expect(v).toEqual({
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
    // once frozen, the viewer carries the instant the company stopped being active (the frozen
    // rule's), not that of the latest status change
    const frozenSince = new Date(T0.getTime() - 3_600_000);
    const changedAt = new Date(T0.getTime() - 60_000);
    await db
      .update(companies)
      .set({ status: 'suspended', statusChangedAt: changedAt, frozenSince })
      .where(eq(companies.id, company.id));
    expect(await viewerFromToken(db, token, T0)).toMatchObject({ companyStatus: 'suspended', companyFrozenSince: frozenSince });
  });

  it('user timezone overrides company timezone', async () => {
    const { user } = await setup({ timezone: 'Europe/Paris' });
    const { token } = await createSession(db, user.id, { kind: 'web', now: T0 });
    expect((await viewerFromToken(db, token, T0))!.timezone).toBe('Europe/Paris');
  });

  it('session kind is enforced when asked', async () => {
    const { user } = await setup();
    const web = await createSession(db, user.id, { kind: 'web', now: T0 });
    const device = await createSession(db, user.id, { kind: 'device', now: T0 });
    expect(await viewerFromToken(db, web.token, T0, { kind: 'device' })).toBeNull();
    expect(await viewerFromToken(db, device.token, T0, { kind: 'web' })).toBeNull();
    expect(await viewerFromToken(db, device.token, T0, { kind: 'device' })).not.toBeNull();
    expect(await viewerFromToken(db, web.token, T0, { kind: 'web' })).not.toBeNull();
    // without the option either kind works
    expect(await viewerFromToken(db, web.token, T0)).not.toBeNull();
    expect(await viewerFromToken(db, device.token, T0)).not.toBeNull();
  });

  it('a session of the wrong kind is not refreshed', async () => {
    const { user } = await setup();
    const web = await createSession(db, user.id, { kind: 'web', now: T0 });
    await viewerFromToken(db, web.token, new Date(T0.getTime() + 2 * 3_600_000), { kind: 'device' });
    expect((await db.select().from(sessions))[0]!.lastSeenAt.getTime()).toBe(T0.getTime());
  });

  it('unknown token has no viewer', async () => {
    await setup();
    expect(await viewerFromToken(db, 'nope', T0)).toBeNull();
  });

  it('expired session', async () => {
    const { user } = await setup();
    const { token } = await createSession(db, user.id, { kind: 'web', now: T0 });
    expect(await viewerFromToken(db, token, new Date(T0.getTime() + 31 * DAY))).toBeNull();
    expect(await viewerFromToken(db, token, new Date(T0.getTime() + 29 * DAY))).not.toBeNull();
  });

  it('deactivated member has no viewer', async () => {
    const { user, membership } = await setup();
    const { token } = await createSession(db, user.id, { kind: 'web', now: T0 });
    await db
      .update(memberships)
      .set({ status: 'deactivated' })
      .where(eq(memberships.id, membership.id));
    expect(await viewerFromToken(db, token, T0)).toBeNull();
  });

  it('user without membership has no viewer', async () => {
    const user = await insertUser(db);
    const { token } = await createSession(db, user.id, { kind: 'web', now: T0 });
    expect(await viewerFromToken(db, token, T0)).toBeNull();
  });

  it('revoked session has no viewer', async () => {
    const { user } = await setup();
    const { token } = await createSession(db, user.id, { kind: 'web', now: T0 });
    await revokeSession(db, token);
    expect(await viewerFromToken(db, token, T0)).toBeNull();
  });

  it('sliding expiry: refreshes at most once per hour', async () => {
    const { user } = await setup();
    const { token } = await createSession(db, user.id, { kind: 'web', now: T0 });
    const read = async () => (await db.select().from(sessions))[0]!;

    // within the hour: no write
    await viewerFromToken(db, token, new Date(T0.getTime() + 30 * 60_000));
    expect((await read()).lastSeenAt.getTime()).toBe(T0.getTime());

    // after an hour: refreshed and extended
    const t2 = new Date(T0.getTime() + 2 * 3_600_000);
    await viewerFromToken(db, token, t2);
    const row = await read();
    expect(row.lastSeenAt.getTime()).toBe(t2.getTime());
    expect(row.expiresAt.getTime()).toBe(t2.getTime() + 30 * DAY);

    // use at day 20 pushes expiry beyond the original day 30
    await viewerFromToken(db, token, new Date(T0.getTime() + 20 * DAY));
    expect(await viewerFromToken(db, token, new Date(T0.getTime() + 49 * DAY))).not.toBeNull();
  });

  it('login is case-insensitive on email', async () => {
    const user = await insertUser(db, {
      email: 'sam@example.com',
      passwordHash: await hashPassword('pw-12345'),
    });
    expect(await loginWithPassword(db, 'Sam@Example.COM', 'pw-12345')).toEqual({ userId: user.id });
    expect(await loginWithPassword(db, 'sam@example.com', 'bad')).toBeNull();
    expect(await loginWithPassword(db, 'ghost@example.com', 'pw-12345')).toBeNull();
  });

  it('login does comparable work when the user is unknown', async () => {
    await insertUser(db, {
      email: 'sam@example.com',
      passwordHash: await hashPassword('pw-12345'),
    });
    const time = async (e: string) => {
      const s = performance.now();
      await loginWithPassword(db, e, 'pw-12345x');
      return performance.now() - s;
    };
    await time('sam@example.com'); // warm up
    const known = await time('sam@example.com');
    const unknown = await time('ghost@example.com');
    expect(unknown).toBeGreaterThan(known * 0.4);
  });

  it('AppError and cookie name', () => {
    const e = new AppError('forbidden', 403);
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('forbidden');
    expect(e.status).toBe(403);
    expect(SESSION_COOKIE).toBe('quart_session');
  });
});
