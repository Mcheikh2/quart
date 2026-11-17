import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SCREENSHOT_BYTES, MAX_THUMB_BYTES } from '@quart/shared';
import { createFakeClerk, fakeClerkIdFor } from '@/server/auth/clerk-fake';
import { closeDb, type Db } from '@/server/db/client';
import { companies, memberships, screenshots, sessions, users } from '@/server/db/schema';
import { listOwnScreenshots } from '@/server/screenshots';
import { getObjectStore, setObjectStoreForTests } from '@/server/storage/object-store';
import { storeDemoImages } from '../scripts/demo-images';
import {
  DEMO_COMPANY_NAME,
  DEMO_EMAILS,
  DEMO_OWNER_EMAIL,
  DEMO_PASSWORD,
  assertSeedTarget,
  demoClerkMode,
  demoClerkSeam,
  planDemoReset,
  seedDemo,
} from '../scripts/demo';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';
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

  const opts = { now: MOCKUP_DAY.now, timezone: MOCKUP_DAY.timezone };
  const companyIds = async () => (await db.select({ id: companies.id }).from(companies)).map((c) => c.id);
  const emails = async () => (await db.select({ email: users.email }).from(users)).map((u) => u.email);

  /** A real tenant that happens to use the demo's name, with its own owner and session. */
  async function lookalike() {
    const company = await insertCompany(db, { name: DEMO_COMPANY_NAME });
    const user = await insertUser(db, { email: 'mehdi@medina-digital.tn', name: 'Mehdi Chérif' });
    await insertMembership(db, company.id, user.id, 'owner');
    await db.insert(sessions).values({
      userId: user.id,
      kind: 'device',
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

  it('the demo company is active on the trial plan, ending 14 days after the seed', async () => {
    const { ids } = await seedDemo(db, opts);
    const [demo] = await db.select().from(companies).where(eq(companies.id, ids.companyId));
    expect(demo).toMatchObject({ status: 'active', plan: 'trial', seats: null });
    expect(demo!.trialEndsAt?.getTime()).toBe(opts.now.getTime() + 14 * 86_400_000);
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

describe('seedDemo and Clerk', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(() => closeDb(db));

  const opts = { now: MOCKUP_DAY.now, timezone: MOCKUP_DAY.timezone };
  const demoUsers = async () =>
    (
      await db
        .select({ email: users.email, name: users.name, clerkUserId: users.clerkUserId })
        .from(users)
        .where(inArray(users.email, [...DEMO_EMAILS]))
    ).sort((a, b) => a.email.localeCompare(b.email));

  it('seed:demo without Clerk keys gives fake ids', async () => {
    const first = await seedDemo(db, opts);
    expect(first.clerk).toEqual({ mode: 'fake', created: 0, found: 0, skipped: [] });
    const people = await demoUsers();
    expect(people).toHaveLength(DEMO_EMAILS.length);
    // the ids fake mode knows as these verified addresses (with the demo password)
    for (const person of people) expect(person.clerkUserId).toBe(fakeClerkIdFor(person.email));

    // idempotent: the same ids again, no clash with the replaced demo's
    await seedDemo(db, opts);
    expect(await demoUsers()).toEqual(people);
  });

  it('the command picks fake ids in fake mode or without CLERK_SECRET_KEY, and never refuses', () => {
    expect(demoClerkMode({})).toBe('fake');
    expect(demoClerkMode({ CLERK_SECRET_KEY: '   ' })).toBe('fake');
    expect(demoClerkMode({ QUART_FAKE_CLERK: '1' })).toBe('fake');
    // fake mode wins: a fake-mode server knows the fake ids, never the real ones
    expect(demoClerkMode({ QUART_FAKE_CLERK: '1', CLERK_SECRET_KEY: 'sk_test_x' })).toBe('fake');
    expect(demoClerkMode({ CLERK_SECRET_KEY: 'sk_test_x' })).toBe('live');
  });

  it('a production key (sk_live_) refuses without --allow-live-clerk, before Clerk is built or asked', () => {
    const clerk = createFakeClerk();
    const build = vi.fn(() => clerk);
    const live = { CLERK_SECRET_KEY: ' sk_live_not_a_real_key ' };
    const refusal = () => demoClerkSeam(live, { allowLiveClerk: false, getClerk: build });
    expect(refusal).toThrow(/sk_live_[\s\S]*--allow-live-clerk/);
    // the message names the kind of key, never the key
    expect(refusal).toThrow(expect.objectContaining({ message: expect.not.stringContaining('not_a_real_key') }));
    expect(build).not.toHaveBeenCalled();
    expect(clerk.calls).toEqual([]);

    // with the flag, or a development instance's key, the live seam
    expect(demoClerkSeam(live, { allowLiveClerk: true, getClerk: build })).toBe(clerk);
    expect(demoClerkSeam({ CLERK_SECRET_KEY: 'sk_test_x' }, { allowLiveClerk: false, getClerk: build })).toBe(clerk);
    // fake mode or no key: no Clerk at all, and never a refusal (nothing would reach Clerk)
    build.mockClear();
    expect(demoClerkSeam({ QUART_FAKE_CLERK: '1', CLERK_SECRET_KEY: 'sk_live_x' }, { allowLiveClerk: false, getClerk: build })).toBeNull();
    expect(demoClerkSeam({}, { allowLiveClerk: false, getClerk: build })).toBeNull();
    expect(build).not.toHaveBeenCalled();
    expect(clerk.calls).toEqual([]);
  });

  it('with Clerk keys: each demo person is a Clerk user with the demo password and a verified address, linked; a re-run finds them', async () => {
    const clerk = createFakeClerk();
    const first = await seedDemo(db, { ...opts, clerk });
    expect(first.clerk).toEqual({ mode: 'live', created: DEMO_EMAILS.length, found: 0, skipped: [] });
    const people = await demoUsers();
    for (const person of people) {
      const account = [...clerk.users.values()].find((u) => u.primaryEmail === person.email);
      expect(account, person.email).toMatchObject({ emailVerified: true, password: DEMO_PASSWORD, name: person.name });
      expect(person.clerkUserId).toBe(account!.id);
    }

    const second = await seedDemo(db, { ...opts, clerk });
    expect(second.clerk).toEqual({ mode: 'live', created: 0, found: DEMO_EMAILS.length, skipped: [] });
    expect(await demoUsers()).toEqual(people);
    expect(clerk.calls.filter((c) => c === 'createUser')).toHaveLength(DEMO_EMAILS.length);
    expect(clerk.users.size).toBe(DEMO_EMAILS.length);
  });

  it('a Clerk account without the demo address as its verified primary one is left unlinked', async () => {
    const clerk = createFakeClerk();
    clerk.addUser({ email: 'sara@demo.quart', emailVerified: false });
    const { clerk: result } = await seedDemo(db, { ...opts, clerk });
    expect(result.created).toBe(DEMO_EMAILS.length - 1);
    expect(result.skipped).toEqual([expect.stringMatching(/^sara@demo\.quart: /)]);
    const sara = (await demoUsers()).find((p) => p.email === 'sara@demo.quart');
    expect(sara?.clerkUserId).toBeNull();
    // nothing made over it
    expect([...clerk.users.values()].filter((u) => u.primaryEmail === 'sara@demo.quart')).toHaveLength(1);
  });

  it('a Clerk id another Quart user already holds is left alone', async () => {
    const outsider = await insertUser(db, { email: 'sara.moved@example.com', clerkUserId: fakeClerkIdFor('sara@demo.quart') });
    const { clerk: result } = await seedDemo(db, opts);
    expect(result.skipped).toEqual([expect.stringMatching(/^sara@demo\.quart: /)]);
    expect((await demoUsers()).find((p) => p.email === 'sara@demo.quart')?.clerkUserId).toBeNull();
    const [kept] = await db.select({ clerkUserId: users.clerkUserId }).from(users).where(eq(users.id, outsider.id));
    expect(kept!.clerkUserId).toBe(fakeClerkIdFor('sara@demo.quart'));
  });

  it('refuses before asking Clerk when the demo cannot be reset', async () => {
    const clerk = createFakeClerk();
    const { ids } = await seedDemo(db, opts);
    const outsider = await insertUser(db, { email: 'real.person@example.com' });
    await insertMembership(db, ids.companyId, outsider.id, 'employee');
    await expect(seedDemo(db, { ...opts, clerk })).rejects.toThrow(/real\.person@example\.com/);
    expect(clerk.calls).toEqual([]);
  });
});

describe('seedDemo screenshots', () => {
  // The real local store, in a temp folder: it applies the storage key check the API does.
  const saved = {
    driver: process.env.STORAGE_DRIVER,
    dir: process.env.STORAGE_LOCAL_DIR,
    secret: process.env.STORAGE_SIGNING_SECRET,
  };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  let db: Db;
  let dir: string;
  beforeEach(async () => {
    db = await createTestDb();
    dir = mkdtempSync(join(tmpdir(), 'quart-test-demo-objects-'));
    process.env.STORAGE_DRIVER = 'local';
    process.env.STORAGE_LOCAL_DIR = dir;
    process.env.STORAGE_SIGNING_SECRET = 'test-secret';
    setObjectStoreForTests(null);
  });
  afterEach(async () => {
    await closeDb(db);
    setObjectStoreForTests(null);
    restore('STORAGE_DRIVER', saved.driver);
    restore('STORAGE_LOCAL_DIR', saved.dir);
    restore('STORAGE_SIGNING_SECRET', saved.secret);
    rmSync(dir, { recursive: true, force: true });
  });

  const opts = { now: MOCKUP_DAY.now, timezone: MOCKUP_DAY.timezone };
  // Encoding every demo image with sharp takes ~1.3 s alone, but several times that while the
  // whole web suite runs in parallel (many PGlite databases at once).
  const ENCODING = { timeout: 30_000 };

  it('the seeded screenshots list without error through listOwnScreenshots', async () => {
    const { ids, day } = await seedDemo(db, opts);
    for (const membership of [ids.people.sara, ids.people.hedi]) {
      const shots = await listOwnScreenshots(db, viewerFor(membership), day, MOCKUP_DAY.now);
      expect(shots.length).toBeGreaterThan(0);
      for (const shot of shots) expect(shot.thumbUrl).toContain('/api/v1/files/');
    }
  });

  const keysOf = (companyId: string) =>
    db
      .select({ key: screenshots.storageKey, thumbKey: screenshots.thumbKey })
      .from(screenshots)
      .where(eq(screenshots.companyId, companyId));
  const isWebp = (bytes: Buffer) =>
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP';

  it('stores a small WebP image and thumbnail for each seeded screenshot, with local storage', ENCODING, async () => {
    const { ids, objects } = await seedDemo(db, opts);
    const rows = await keysOf(ids.companyId);
    expect(rows.length).toBeGreaterThan(0);
    expect(objects.write.map((o) => o.key).sort()).toEqual(rows.map((r) => r.key).sort());

    expect(await storeDemoImages(objects)).toEqual({ stored: true, written: rows.length, removed: 0 });
    const store = getObjectStore();
    for (const { key, thumbKey } of rows) {
      const full = readFileSync(join(dir, key));
      const thumb = readFileSync(join(dir, thumbKey));
      expect(isWebp(full) && isWebp(thumb)).toBe(true);
      expect(full.length).toBeLessThanOrEqual(MAX_SCREENSHOT_BYTES);
      expect(thumb.length).toBeLessThanOrEqual(MAX_THUMB_BYTES);
      // what registering a real upload checks
      expect((await store.head(key))?.bytes).toBe(full.length);
      expect((await store.head(thumbKey))?.bytes).toBe(thumb.length);
    }
  });

  it("re-seeding removes the replaced demo's images", ENCODING, async () => {
    const first = await seedDemo(db, opts);
    await storeDemoImages(first.objects);
    const old = await keysOf(first.ids.companyId);

    const second = await seedDemo(db, opts);
    expect(second.objects.remove.sort()).toEqual(old.flatMap((r) => [r.key, r.thumbKey]).sort());
    expect(await storeDemoImages(second.objects)).toMatchObject({ removed: old.length * 2 });

    for (const { key, thumbKey } of old) {
      expect(existsSync(join(dir, key)) || existsSync(join(dir, thumbKey))).toBe(false);
    }
    for (const { key } of await keysOf(second.ids.companyId)) {
      expect(existsSync(join(dir, key))).toBe(true);
    }
  });

  it('writes nothing unless STORAGE_DRIVER is local', async () => {
    const { objects } = await seedDemo(db, opts);
    process.env.STORAGE_DRIVER = 's3';
    expect(await storeDemoImages(objects)).toEqual({ stored: false, written: 0, removed: 0 });
    expect(readdirSync(dir)).toEqual([]);
  });
});
