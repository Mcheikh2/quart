/**
 * The seat limit on invites (spec §5.3 and §5.3a). Seats cap active members plus pending invites
 * (not accepted, not expired); null is unlimited. A refused invite is audited with counts only.
 *
 * Concurrency: PGlite is one connection, so two transactions never truly overlap there and a race
 * test passes with or without the company row lock. On PGlite these tests check the code path
 * instead (the lock is the transaction's first statement, the count and the insert follow it in
 * the same transaction). The lock itself is proved on PostgreSQL by the last block, which runs
 * when QUART_TEST_POSTGRES_URL points at a throwaway database (it adds rows and leaves them):
 *
 *   QUART_TEST_POSTGRES_URL=postgres://postgres@localhost:3206/quart_test pnpm --filter @quart/web test -- seats
 */
import { and, eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Viewer } from '@/server/auth/viewer';

const session = vi.hoisted(() => ({ viewer: null as Viewer | null }));
vi.mock('@/server/web-session', () => ({ requireWebViewer: async () => session.viewer }));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));

import { inviteAction } from '@/app/(app)/team/actions';
import {
  closeDb,
  createDb,
  resetDbForTests,
  runMigrations,
  setDbForTests,
  type Db,
} from '@/server/db/client';
import { auditLog, companies, invites, memberships } from '@/server/db/schema';
import { acceptInvite, createInvite, listPendingInvites } from '@/server/invites';
import { seatUsage } from '@/server/seats';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';
import { recordingDb } from './helpers/recording-db';

const T0 = new Date('2026-11-12T13:32:00Z');
const DAY = 86_400_000;

/** A company with `seats`, its owner (one active member) and `extra` more active members. */
async function companyWith(db: Db, seats: number | null, extra = 0) {
  const company = await insertCompany(db, { seats });
  const owner = await insertMembership(db, company.id, (await insertUser(db)).id, 'owner');
  for (let i = 0; i < extra; i++) {
    await insertMembership(db, company.id, (await insertUser(db)).id, 'employee');
  }
  return { company, owner: viewerFor(owner, { name: 'Sami Ferchichi' }) };
}

const invite = (
  db: Db,
  viewer: Viewer,
  email: string,
  now = T0,
  role: 'employee' | 'admin' = 'employee',
) => createInvite(db, viewer, { email, role, now });

async function pendingEmails(db: Db, companyId: string): Promise<string[]> {
  const rows = await db
    .select({ email: invites.email })
    .from(invites)
    .where(and(eq(invites.companyId, companyId), isNull(invites.acceptedAt)))
    .orderBy(invites.email);
  return rows.map((r) => r.email);
}

describe('the seat limit on invites', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    resetDbForTests();
    session.viewer = null;
    await closeDb(db);
  });

  it('invite refused when active members + pending invites reach seats', async () => {
    const { company, owner } = await companyWith(db, 3, 1);
    await invite(db, owner, 'a@x.test');
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 3, seats: 3 });

    await expect(invite(db, owner, 'b@x.test')).rejects.toMatchObject({
      code: 'seat_limit',
      status: 409,
      details: { used: 3, seats: 3 },
    });
    expect(await pendingEmails(db, company.id)).toEqual(['a@x.test']);
  });

  it('re-inviting a pending email does not count it twice', async () => {
    const { company, owner } = await companyWith(db, 3, 1);
    const first = await invite(db, owner, 'a@x.test');
    const again = await invite(db, owner, 'A@x.test', new Date(T0.getTime() + 60_000), 'admin');
    expect(again.inviteId).not.toBe(first.inviteId);
    const rows = await db.select().from(invites).where(eq(invites.companyId, company.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: 'a@x.test', role: 'admin' });
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 3, seats: 3 });
  });

  it('re-issuing a pending invite is never refused, even with seats below use', async () => {
    const { company, owner } = await companyWith(db, 3, 1);
    await invite(db, owner, 'a@x.test');
    // the seller lowers the plan to 2 seats: 2 active + a pending a@x is 3 > 2
    await db.update(companies).set({ seats: 2 }).where(eq(companies.id, company.id));
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 3, seats: 2 });

    // a new link for a@x takes no new seat
    await invite(db, owner, 'a@x.test', new Date(T0.getTime() + 60_000));
    expect(await pendingEmails(db, company.id)).toEqual(['a@x.test']);
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 3, seats: 2 });
    // a new address still is refused
    await expect(invite(db, owner, 'b@x.test')).rejects.toMatchObject({ code: 'seat_limit' });
  });

  it('re-inviting an address whose invite expired takes a new seat, so it is refused when full', async () => {
    const { company, owner } = await companyWith(db, 3, 1);
    // sent 8 days ago, so it expired yesterday
    await invite(db, owner, 'a@x.test', new Date(T0.getTime() - 8 * DAY));
    await db.update(companies).set({ seats: 2 }).where(eq(companies.id, company.id));
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 2, seats: 2 });

    await expect(invite(db, owner, 'a@x.test')).rejects.toMatchObject({
      code: 'seat_limit',
      details: { used: 2, seats: 2 },
    });
    // the refusal rolled back the delete: the expired invite is still there, unchanged
    expect(await pendingEmails(db, company.id)).toEqual(['a@x.test']);
  });

  it('expired invites and deactivated members do not count', async () => {
    const { company, owner } = await companyWith(db, 3, 1);
    await insertMembership(db, company.id, (await insertUser(db)).id, 'employee', 'deactivated');
    // sent 8 days ago, so it expired yesterday
    await invite(db, owner, 'old@x.test', new Date(T0.getTime() - 8 * DAY));
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 2, seats: 3 });

    await invite(db, owner, 'new@x.test');
    await expect(invite(db, owner, 'third@x.test')).rejects.toMatchObject({ code: 'seat_limit' });
    // the expired address can be invited again only while a seat is free
    await expect(invite(db, owner, 'old@x.test')).rejects.toMatchObject({ code: 'seat_limit' });
  });

  it('null seats is unlimited', async () => {
    const { company, owner } = await companyWith(db, null, 2);
    for (let i = 0; i < 5; i++) await invite(db, owner, `p${i}@x.test`);
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 8, seats: null });
  });

  it('seats lowered below use removes nobody and accepting an earlier invite still works', async () => {
    const { company, owner } = await companyWith(db, 3, 0);
    const a = await invite(db, owner, 'a@x.test');
    await invite(db, owner, 'b@x.test');
    // the seller lowers the plan to one seat
    await db.update(companies).set({ seats: 1 }).where(eq(companies.id, company.id));

    await expect(invite(db, owner, 'c@x.test')).rejects.toMatchObject({
      code: 'seat_limit',
      details: { used: 3, seats: 1 },
    });
    const accepted = await acceptInvite(db, {
      token: a.token,
      name: 'Aïcha Mejri',
      clerkUser: {
        id: 'user_aicha',
        primaryEmail: 'a@x.test',
        emailVerified: true,
        name: '',
        totpEnabled: false,
        unsafeMetadata: {},
      },
      locale: 'fr',
      now: new Date(T0.getTime() + DAY),
    });
    const members = await db.select().from(memberships).where(eq(memberships.companyId, company.id));
    expect(members.map((m) => m.status)).toEqual(['active', 'active']);
    expect(members.map((m) => m.id)).toContain(accepted.membershipId);
    expect((await listPendingInvites(db, owner, T0)).map((i) => i.email)).toEqual(['b@x.test']);
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 3, seats: 1 });
  });

  it('the refusal is audited as invite.seat_limit_refused with counts only', async () => {
    const { company, owner } = await companyWith(db, 3, 1);
    await invite(db, owner, 'a@x.test');
    await expect(invite(db, owner, 'nadia.ferjani@medinadigital.tn')).rejects.toMatchObject({
      code: 'seat_limit',
    });

    const rows = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, 'invite.seat_limit_refused'));
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({
      companyId: company.id,
      actorUserId: owner.userId,
      targetType: 'company',
      targetId: company.id,
    });
    expect(row.meta).toEqual({ seats: 3, used: 3 });
    expect(JSON.stringify(row)).not.toMatch(/nadia|medinadigital/);
    // the refused invite left nothing else: no invite row, no invite.created entry
    const created = await db.select().from(auditLog).where(eq(auditLog.action, 'invite.created'));
    expect(created).toHaveLength(1);
    expect(JSON.stringify(created)).not.toMatch(/nadia/);
  });

  it('two concurrent invites at the last seat: exactly one succeeds', async () => {
    // one seat left
    const { company, owner } = await companyWith(db, 3, 1);
    const results = await Promise.allSettled([
      invite(db, owner, 'b@x.test'),
      invite(db, owner, 'c@x.test'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.filter((r) => r.status === 'rejected');
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'seat_limit' });
    expect(await seatUsage(db, company.id, T0)).toEqual({ used: 3, seats: 3 });
    expect(await pendingEmails(db, company.id)).toHaveLength(1);
  });

  it("the Team page's invite action says the seat limit with its numbers, in FR and EN", async () => {
    const { owner } = await companyWith(db, 2, 1);
    setDbForTests(db);
    const form = new FormData();
    form.set('email', 'nadia.ferjani@medinadigital.tn');
    form.set('role', 'employee');

    // "(2 sur 2)" never breaks across lines: non-breaking spaces around "sur" / "of".
    // "contactez-nous" / "contact us" links to the seller (SELLER_CONTACT_EMAIL, here its dev default).
    session.viewer = { ...owner, locale: 'fr' };
    const fr = await inviteAction(form);
    expect(fr).toEqual({
      ok: false,
      error:
        'Toutes les places de votre offre sont prises (2 sur 2). Libérez une place ou contactez-nous pour en ajouter.',
      contact: { text: 'contactez-nous', href: 'mailto:contact@quart.app' },
    });
    session.viewer = { ...owner, locale: 'en' };
    const en = await inviteAction(form);
    expect(en).toEqual({
      ok: false,
      error: 'Every seat on your plan is taken (2 of 2). Free a seat or contact us to add more.',
      contact: { text: 'contact us', href: 'mailto:contact@quart.app' },
    });
    // The panel links those words where they stand in the sentence, so they appear there once.
    for (const r of [fr, en]) {
      if (r.ok || !r.contact) throw new Error('expected a refusal with a contact link');
      expect(r.error.split(r.contact.text)).toHaveLength(2);
    }
  });

  it('SELLER_CONTACT_EMAIL sets the address; production refuses to run without it', async () => {
    const { sellerContactEmail } = await import('@/server/env');
    try {
      vi.stubEnv('SELLER_CONTACT_EMAIL', ' ventes@quart.tn ');
      expect(sellerContactEmail()).toBe('ventes@quart.tn');
      vi.stubEnv('SELLER_CONTACT_EMAIL', '');
      expect(sellerContactEmail()).toBe('contact@quart.app');
      vi.stubEnv('NODE_ENV', 'production');
      expect(() => sellerContactEmail()).toThrow(/SELLER_CONTACT_EMAIL/);
      vi.stubEnv('SELLER_CONTACT_EMAIL', 'ventes@quart.tn');
      expect(sellerContactEmail()).toBe('ventes@quart.tn');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('SELLER_CONTACT_EMAIL must be one plain address: production refuses anything else, development warns and uses its default', async () => {
    const { sellerContactEmail } = await import('@/server/env');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // a typo, two addresses, a display name, mailto headers, a space inside
    const bad = [
      'ventes@quart',
      'ventes@quart.tn, contact@quart.tn',
      'Ventes <ventes@quart.tn>',
      'ventes@quart.tn?subject=Bonjour',
      'ventes@quart.tn&cc=x@y.z',
      'ventes;x@quart.tn',
      'ven tes@quart.tn',
      '"ventes"@quart.tn',
    ];
    try {
      for (const value of bad) {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('SELLER_CONTACT_EMAIL', value);
        expect(() => sellerContactEmail(), value).toThrow(/SELLER_CONTACT_EMAIL/);
        vi.stubEnv('NODE_ENV', 'development');
        expect(sellerContactEmail(), value).toBe('contact@quart.app');
      }
      // one warning per bad value, however often it is read, naming the variable
      expect(sellerContactEmail()).toBe('contact@quart.app');
      expect(warn).toHaveBeenCalledTimes(bad.length);
      expect(String(warn.mock.calls[0]![0])).toMatch(/SELLER_CONTACT_EMAIL/);
      // a plain address still passes, in both
      vi.stubEnv('SELLER_CONTACT_EMAIL', 'ventes@quart.tn');
      expect(sellerContactEmail()).toBe('ventes@quart.tn');
      vi.stubEnv('NODE_ENV', 'production');
      expect(sellerContactEmail()).toBe('ventes@quart.tn');
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });
});

const LOCK = /^select .+ from "companies" where "companies"\."id" = \$1 for update$/;
const COUNT = /count\(\*\)/;
const INSERT_INVITE = /^insert into "invites"/;
const INSERT_AUDIT = /^insert into "audit_log"/;

describe('the seat count is taken under the company row lock (code path, on PGlite)', () => {
  it('an invite locks the company row, then counts and inserts in the same transaction', async () => {
    const { db, log, close } = await recordingDb();
    try {
      const { owner } = await companyWith(db, 3, 1);
      log.length = 0;
      await invite(db, owner, 'a@x.test');

      const begin = log.indexOf('BEGIN');
      const end = log.indexOf('COMMIT');
      expect(begin).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(begin);
      const inTx = log.slice(begin + 1, end);
      expect(inTx[0]).toMatch(LOCK);
      const count = inTx.findIndex((q) => COUNT.test(q));
      expect(count).toBeGreaterThan(0);
      expect(inTx.findIndex((q) => INSERT_INVITE.test(q))).toBeGreaterThan(count);
      // nothing counts seats outside the locked transaction
      expect([...log.slice(0, begin), ...log.slice(end)].some((q) => COUNT.test(q))).toBe(false);
    } finally {
      await close();
    }
  });

  it('a refusal rolls the transaction back, then writes its audit row on its own', async () => {
    const { db, log, close } = await recordingDb();
    try {
      const { owner } = await companyWith(db, 2, 1);
      log.length = 0;
      await expect(invite(db, owner, 'a@x.test')).rejects.toMatchObject({ code: 'seat_limit' });

      const begin = log.indexOf('BEGIN');
      const rollback = log.indexOf('ROLLBACK');
      expect(rollback).toBeGreaterThan(begin);
      expect(log.slice(begin + 1)[0]).toMatch(LOCK);
      expect(log.some((q) => INSERT_INVITE.test(q))).toBe(false);
      const audits = log.flatMap((q, i) => (INSERT_AUDIT.test(q) ? [i] : []));
      expect(audits).toHaveLength(1);
      expect(audits[0]).toBeGreaterThan(rollback);
    } finally {
      await close();
    }
  });
});

const PG_URL = process.env.QUART_TEST_POSTGRES_URL;

describe.runIf(PG_URL)('the company row lock on PostgreSQL (QUART_TEST_POSTGRES_URL)', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createDb(PG_URL!);
    await runMigrations(db);
  });
  afterEach(async () => {
    await closeDb(db);
  });

  it('two concurrent invites at the last seat: exactly one succeeds', async () => {
    for (let round = 0; round < 5; round++) {
      const { company, owner } = await companyWith(db, 3, 1);
      const results = await Promise.allSettled([
        invite(db, owner, 'b@x.test'),
        invite(db, owner, 'c@x.test'),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(refused.reason).toMatchObject({ code: 'seat_limit' });
      expect(await seatUsage(db, company.id, T0)).toEqual({ used: 3, seats: 3 });
    }
  });

  it('an invite waits for the company row lock, then counts the seat taken meanwhile', async () => {
    const { default: postgres } = await import('postgres');
    const { company, owner } = await companyWith(db, 3, 1);
    const other = postgres(PG_URL!, { max: 1 });
    try {
      let outcome: Promise<'invited' | 'refused'> | undefined;
      await other.begin(async (sql) => {
        await sql`select id from companies where id = ${company.id} for update`;
        outcome = invite(db, owner, 'b@x.test').then(
          () => 'invited' as const,
          (err: { code?: string }) => {
            if (err.code !== 'seat_limit') throw err;
            return 'refused' as const;
          },
        );
        const early = await Promise.race([
          outcome,
          new Promise<'waiting'>((done) => setTimeout(() => done('waiting'), 400)),
        ]);
        expect(early).toBe('waiting');
        // the other transaction takes the last seat while the invite waits
        await sql`insert into invites (company_id, email, role, token_hash, invited_by_user_id, expires_at)
          values (${company.id}, 'a@x.test', 'employee', ${`lock-test-${company.id}`}, ${owner.userId},
                  ${new Date(T0.getTime() + 7 * DAY)})`;
      });
      expect(await outcome).toBe('refused');
      expect(await seatUsage(db, company.id, T0)).toEqual({ used: 3, seats: 3 });
    } finally {
      await other.end();
    }
  });
});
