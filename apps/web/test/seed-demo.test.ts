import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, type Db } from '@/server/db/client';
import { companies, memberships, sessions, users } from '@/server/db/schema';
import {
  DEMO_COMPANY_NAME,
  DEMO_EMAILS,
  DEMO_OWNER_EMAIL,
  assertSeedTarget,
  planDemoReset,
  seedDemo,
} from '../scripts/demo';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';
import { MOCKUP_DAY } from './fixtures/mockup-day';

describe('assertSeedTarget', () => {
  it('accepts a local PGlite database', () => {
    expect(() => assertSeedTarget('pglite://./.data/dev')).not.toThrow();
    expect(() => assertSeedTarget('pglite://memory')).not.toThrow();
  });

  it('refuses any other database unless --force-remote is given', () => {
    expect(() => assertSeedTarget('postgres://quart:secret@db.example.com/quart')).toThrow(
      /--force-remote/,
    );
    expect(() => assertSeedTarget('postgresql://localhost/quart')).toThrow(/--force-remote/);
    expect(() =>
      assertSeedTarget('postgres://localhost/quart', { forceRemote: true }),
    ).not.toThrow();
  });

  it('never repeats the credentials of the URL it refuses', () => {
    expect(() => assertSeedTarget('postgres://quart:secret@db.example.com/quart')).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('secret') }),
    );
  });

  it('refuses production, even when forced', () => {
    expect(() => assertSeedTarget('pglite://./.data/dev', { nodeEnv: 'production' })).toThrow(
      /production/,
    );
    expect(() =>
      assertSeedTarget('postgres://localhost/quart', { forceRemote: true, nodeEnv: 'production' }),
    ).toThrow(/production/);
  });
});

describe('seedDemo', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(() => closeDb(db));

  const opts = { now: MOCKUP_DAY.now, timezone: MOCKUP_DAY.timezone, passwordHash: 'hash' };
  const companyIds = async () => (await db.select({ id: companies.id }).from(companies)).map((c) => c.id);
  const emails = async () => (await db.select({ email: users.email }).from(users)).map((u) => u.email);

  /** A real tenant that happens to use the demo's name, with its own owner and session. */
  async function lookalike() {
    const company = await insertCompany(db, { name: DEMO_COMPANY_NAME });
    const user = await insertUser(db, { email: 'mehdi@medina-digital.tn', name: 'Mehdi Chérif' });
    await insertMembership(db, company.id, user.id, 'owner');
    await db.insert(sessions).values({
      userId: user.id,
      kind: 'web',
      tokenHash: 'lookalike-token',
      expiresAt: new Date('2027-01-01T00:00:00Z'),
    });
    return { company, user };
  }

  it('creates the demo company with only demo addresses', async () => {
    const { ids, replaced } = await seedDemo(db, opts);
    expect(replaced).toBe(false);
    expect((await emails()).sort()).toEqual([...DEMO_EMAILS].sort());
    const [owner] = await db
      .select({ email: users.email, role: memberships.role, companyId: memberships.companyId })
      .from(users)
      .innerJoin(memberships, eq(memberships.userId, users.id))
      .where(eq(users.email, DEMO_OWNER_EMAIL));
    expect(owner).toEqual({ email: DEMO_OWNER_EMAIL, role: 'owner', companyId: ids.companyId });
  });

  it('finds the demo by its owner, not by its name', async () => {
    const { company } = await lookalike();
    expect((await planDemoReset(db)).companyId).toBeNull();
    const { ids } = await seedDemo(db, opts);
    const plan = await planDemoReset(db);
    expect(plan.companyId).toBe(ids.companyId);
    expect(plan.companyId).not.toBe(company.id);
    expect(plan.blockers).toEqual([]);
  });

  it('re-seeding replaces the demo and leaves a same-named company untouched', async () => {
    const { company, user } = await lookalike();
    const first = await seedDemo(db, opts);
    const second = await seedDemo(db, opts);

    expect(second.replaced).toBe(true);
    expect((await companyIds()).sort()).toEqual([company.id, second.ids.companyId].sort());
    expect(await companyIds()).not.toContain(first.ids.companyId);
    // the look-alike's owner, membership and session are all still there
    expect(await emails()).toContain('mehdi@medina-digital.tn');
    const kept = await db.select().from(memberships).where(eq(memberships.userId, user.id));
    expect(kept).toHaveLength(1);
    expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toHaveLength(1);
    expect((await emails()).filter((e) => DEMO_EMAILS.includes(e)).sort()).toEqual(
      [...DEMO_EMAILS].sort(),
    );
  });

  it('refuses, before deleting anything, when someone outside the demo joined it', async () => {
    const { ids } = await seedDemo(db, opts);
    const outsider = await insertUser(db, { email: 'real.person@example.com' });
    await insertMembership(db, ids.companyId, outsider.id, 'employee');
    const before = { companies: await companyIds(), emails: (await emails()).sort() };

    await expect(seedDemo(db, opts)).rejects.toThrow(/real\.person@example\.com/);

    expect(await companyIds()).toEqual(before.companies);
    expect((await emails()).sort()).toEqual(before.emails);
  });

  it('refuses, before deleting anything, when a demo address belongs to another company', async () => {
    const { ids } = await seedDemo(db, opts);
    const other = await insertCompany(db, { name: 'Ailleurs' });
    // sara@demo.quart is taken in another company: free the demo one by renaming it first
    await db
      .update(users)
      .set({ email: 'sara.moved@example.com' })
      .where(eq(users.email, 'sara@demo.quart'));
    const sara = await insertUser(db, { email: 'sara@demo.quart' });
    await insertMembership(db, other.id, sara.id, 'owner');
    const before = { companies: await companyIds(), emails: (await emails()).sort() };

    await expect(seedDemo(db, opts)).rejects.toThrow(/sara@demo\.quart/);

    expect(await companyIds()).toEqual(before.companies);
    expect((await emails()).sort()).toEqual(before.emails);
    expect(await companyIds()).toContain(ids.companyId);
  });

  it('never deletes a user outside the demo set', async () => {
    await lookalike();
    const bystander = await insertUser(db, { email: 'bystander@example.com' });
    await insertMembership(db, (await insertCompany(db)).id, bystander.id, 'employee');
    await seedDemo(db, opts);
    await seedDemo(db, opts);
    const outside = (await emails()).filter((e) => !DEMO_EMAILS.includes(e));
    expect(outside.sort()).toEqual(['bystander@example.com', 'mehdi@medina-digital.tn']);
    const demoUsers = await db.select().from(users).where(inArray(users.email, [...DEMO_EMAILS]));
    expect(demoUsers).toHaveLength(DEMO_EMAILS.length);
  });
});
