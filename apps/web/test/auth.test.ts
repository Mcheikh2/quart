import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSession, revokeSession } from '@/server/auth/sessions';
import { viewerFromToken } from '@/server/auth/viewer';
import { AppError } from '@/server/errors';
import { closeDb, type Db } from '@/server/db/client';
import { companies, memberships, sessions, users } from '@/server/db/schema';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';

const T0 = new Date('2026-11-07T10:00:00Z');
const DAY = 86_400_000;

/** Device keys: since Plan 3C the only Quart sessions (signing in on the web is Clerk's). */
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
  const device = (userId: string, now = T0) => createSession(db, userId, { kind: 'device', now });

  it('session token stored hashed', async () => {
    const { user } = await setup();
    const { token } = await device(user.id);
    const rows = await db.select().from(sessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).not.toBe(token);
    expect(rows[0]!.tokenHash).toHaveLength(64);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('a device key lasts 180 days', async () => {
    const { user } = await setup();
    const d = await createSession(db, user.id, {
      kind: 'device',
      deviceName: 'PC',
      platform: 'win',
      now: T0,
    });
    expect(d.expiresAt.getTime()).toBe(T0.getTime() + 180 * DAY);
  });

  it('viewer from session', async () => {
    const { user, company, membership } = await setup({
      name: 'Sam',
      locale: 'en',
      timezone: null,
    });
    const { token } = await device(user.id);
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
    const { token } = await device(user.id);
    expect((await viewerFromToken(db, token, T0))!.timezone).toBe('Europe/Paris');
  });

  it('a device key opens the device API, whether the kind is asked for or not', async () => {
    const { user } = await setup();
    const { token } = await device(user.id);
    expect(await viewerFromToken(db, token, T0, { kind: 'device' })).not.toBeNull();
    expect(await viewerFromToken(db, token, T0)).not.toBeNull();
  });

  it("a seller's device key is no customer", async () => {
    const { user } = await setup();
    const { token } = await device(user.id);
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, user.id));
    expect(await viewerFromToken(db, token, T0)).toBeNull();
  });

  it('unknown token has no viewer', async () => {
    await setup();
    expect(await viewerFromToken(db, 'nope', T0)).toBeNull();
    expect(await viewerFromToken(db, '', T0)).toBeNull();
  });

  it('expired session', async () => {
    const { user } = await setup();
    const { token } = await device(user.id);
    expect(await viewerFromToken(db, token, new Date(T0.getTime() + 181 * DAY))).toBeNull();
    expect(await viewerFromToken(db, token, new Date(T0.getTime() + 179 * DAY))).not.toBeNull();
  });

  it('deactivated member has no viewer', async () => {
    const { user, membership } = await setup();
    const { token } = await device(user.id);
    await db
      .update(memberships)
      .set({ status: 'deactivated' })
      .where(eq(memberships.id, membership.id));
    expect(await viewerFromToken(db, token, T0)).toBeNull();
  });

  it('user without membership has no viewer', async () => {
    const user = await insertUser(db);
    const { token } = await device(user.id);
    expect(await viewerFromToken(db, token, T0)).toBeNull();
  });

  it('revoked session has no viewer', async () => {
    const { user } = await setup();
    const { token } = await device(user.id);
    await revokeSession(db, token);
    expect(await viewerFromToken(db, token, T0)).toBeNull();
  });

  it('sliding expiry: refreshes at most once per hour', async () => {
    const { user } = await setup();
    const { token } = await device(user.id);
    const read = async () => (await db.select().from(sessions))[0]!;

    // within the hour: no write
    await viewerFromToken(db, token, new Date(T0.getTime() + 30 * 60_000));
    expect((await read()).lastSeenAt.getTime()).toBe(T0.getTime());

    // after an hour: refreshed and extended
    const t2 = new Date(T0.getTime() + 2 * 3_600_000);
    await viewerFromToken(db, token, t2);
    const row = await read();
    expect(row.lastSeenAt.getTime()).toBe(t2.getTime());
    expect(row.expiresAt.getTime()).toBe(t2.getTime() + 180 * DAY);

    // use at day 120 pushes expiry beyond the original day 180
    await viewerFromToken(db, token, new Date(T0.getTime() + 120 * DAY));
    expect(await viewerFromToken(db, token, new Date(T0.getTime() + 290 * DAY))).not.toBeNull();
  });

  it('AppError', () => {
    const e = new AppError('forbidden', 403);
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('forbidden');
    expect(e.status).toBe(403);
  });
});
