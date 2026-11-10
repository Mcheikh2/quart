/**
 * What a company status change does to work in progress (spec §5.3a): suspending a company or
 * making it read-only closes its running entries at the change instant, and is audited with the
 * count it closed. Work that ended by then still arrives later (tracking.test.ts and
 * screenshots.test.ts cover the frozen rule itself).
 *
 * Concurrency: a tracking write already in flight when the status changes must be either closed
 * by the change or refused after it, never left running. PGlite is one connection, so the code
 * path is checked instead: the change locks the company row, then every member's tracking lock,
 * and only then closes entries; a tracking write re-reads the status under its member's lock.
 * The last block proves both orders on PostgreSQL when QUART_TEST_POSTGRES_URL points at a
 * throwaway database (it adds rows and leaves them):
 *
 *   QUART_TEST_POSTGRES_URL=postgres://postgres@localhost:3206/quart_test pnpm --filter @quart/web test -- company-lifecycle
 */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EntryUpsert } from '@quart/shared';
import { setCompanyStatus } from '@/server/company-lifecycle';
import { closeDb, createDb, runMigrations, type Db } from '@/server/db/client';
import { auditLog, companies, projects, timeEntries, type CompanyStatus } from '@/server/db/schema';
import { getRunningEntry, recordBlocks, upsertEntry } from '@/server/tracking';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser, viewerFor } from './helpers/factories';
import { recordingDb } from './helpers/recording-db';

const NOW = new Date('2026-11-05T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso: string) => new Date(iso);

async function expectCode(p: Promise<unknown>, code: string, status: number) {
  await expect(p).rejects.toMatchObject({ code, status });
}

/**
 * A company in Tunis with a project, three members (`a` and `b` with running timers, `c` with
 * a closed entry), the seller who acts on it, and another company whose member is tracking.
 */
async function world(db: Db) {
  const company = await insertCompany(db, { timezone: 'Africa/Tunis' });
  const seller = await insertUser(db, { name: 'Sonia Ben Salem', isSuperAdmin: true });
  const [project] = await db.insert(projects).values({ companyId: company.id, name: 'Website' }).returning();
  const member = async (companyId = company.id) =>
    insertMembership(db, companyId, (await insertUser(db)).id, 'employee');
  const entry = async (
    m: { id: string; companyId: string },
    startedAt: string,
    endedAt: string | null,
    projectId = project!.id,
  ) => {
    const id = randomUUID();
    await db.insert(timeEntries).values({
      id,
      companyId: m.companyId,
      membershipId: m.id,
      projectId,
      taskId: null,
      startedAt: at(startedAt),
      endedAt: endedAt ? at(endedAt) : null,
      closedReason: endedAt ? 'device' : null,
      source: 'desktop',
      workDay: startedAt.slice(0, 10),
    });
    return id;
  };
  const row = async (id: string) => (await db.select().from(timeEntries).where(eq(timeEntries.id, id)))[0]!;
  const audits = () =>
    db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, 'company.status_changed'), eq(auditLog.companyId, company.id)))
      .orderBy(auditLog.createdAt);
  const set = (status: CompanyStatus, now = NOW) =>
    setCompanyStatus(db, { companyId: company.id, status, actorUserId: seller.id, now });
  const companyRow = async () => (await db.select().from(companies).where(eq(companies.id, company.id)))[0]!;
  return { company, seller, project: project!, member, entry, row, audits, set, companyRow };
}

describe('setCompanyStatus', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });
  afterEach(async () => {
    await closeDb(db);
  });

  it('suspending closes running entries at the change instant and audits the count', async () => {
    const w = await world(db);
    const [a, b, c] = [await w.member(), await w.member(), await w.member()];
    const running = await w.entry(a, '2026-11-05T08:00:00Z', null);
    // Running for 30 h (a crashed laptop): it ends 24 h after its start, as every close does.
    const stale = await w.entry(b, '2026-11-04T06:00:00Z', null);
    const closed = await w.entry(c, '2026-11-05T06:00:00Z', '2026-11-05T07:00:00Z');
    const elsewhere = await insertCompany(db, { name: 'Elsewhere' });
    const outsider = await w.member(elsewhere.id);
    const [otherProject] = await db.insert(projects).values({ companyId: elsewhere.id, name: 'P' }).returning();
    const theirs = await w.entry(outsider, '2026-11-05T09:00:00Z', null, otherProject!.id);
    const closedBefore = await w.row(closed);

    await w.set('suspended');

    expect(await w.row(running)).toMatchObject({ endedAt: NOW, closedReason: 'status' });
    expect(await w.row(stale)).toMatchObject({ endedAt: at('2026-11-05T06:00:00Z'), closedReason: 'status' });
    expect(await w.row(closed)).toEqual(closedBefore);
    expect(await w.row(theirs)).toMatchObject({ endedAt: null, closedReason: null });
    expect(await w.companyRow()).toMatchObject({ status: 'suspended', statusChangedAt: NOW, frozenSince: NOW });

    const rows = await w.audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      companyId: w.company.id,
      actorUserId: w.seller.id,
      targetType: 'company',
      targetId: w.company.id,
      meta: { from: 'active', to: 'suspended', closedEntries: 2 },
    });
  });

  it('read_only closes them too, and the change commits with its audit row or not at all', async () => {
    const w = await world(db);
    const a = await w.member();
    const running = await w.entry(a, '2026-11-05T10:00:00Z', null);
    await w.set('read_only');
    expect(await w.row(running)).toMatchObject({ endedAt: NOW, closedReason: 'status' });
    expect((await w.audits())[0]!.meta).toEqual({ from: 'active', to: 'read_only', closedEntries: 1 });

    // An unknown company is not_found, and writes nothing.
    await expectCode(
      setCompanyStatus(db, { companyId: randomUUID(), status: 'suspended', actorUserId: w.seller.id, now: NOW }),
      'not_found',
      404,
    );
    expect(await w.audits()).toHaveLength(1);
  });

  it('read_only → active reopens nothing and keeps closed entries', async () => {
    const w = await world(db);
    const a = await w.member();
    const running = await w.entry(a, '2026-11-05T08:00:00Z', null);
    await w.set('read_only');
    const later = new Date(NOW.getTime() + 2 * HOUR);
    await w.set('active', later);

    expect(await w.row(running)).toMatchObject({ endedAt: NOW, closedReason: 'status' });
    expect(await w.companyRow()).toMatchObject({ status: 'active', statusChangedAt: later, frozenSince: null });
    expect((await w.audits()).map((r) => r.meta)).toEqual([
      { from: 'active', to: 'read_only', closedEntries: 1 },
      { from: 'read_only', to: 'active', closedEntries: 0 },
    ]);
    // Tracking is open again: a new timer starts.
    const viewer = viewerFor(a, { companyStatus: 'active', companyFrozenSince: null });
    const entry: EntryUpsert = {
      projectId: w.project.id,
      taskId: null,
      startedAt: new Date(later.getTime() + MIN).toISOString(),
      endedAt: null,
      source: 'desktop',
    };
    await upsertEntry(db, viewer, randomUUID(), entry, new Date(later.getTime() + 2 * MIN));
    expect(await getRunningEntry(db, viewer)).not.toBeNull();
  });

  it('same status twice writes one audit row', async () => {
    const w = await world(db);
    await w.set('suspended');
    await w.set('suspended', new Date(NOW.getTime() + HOUR));
    expect(await w.audits()).toHaveLength(1);
    // The change instant stays the first one: nothing changed the second time.
    expect(await w.companyRow()).toMatchObject({ statusChangedAt: NOW, frozenSince: NOW });

    // Active on an active company: nothing at all.
    const v = await world(db);
    await v.set('active');
    expect(await v.companyRow()).toMatchObject({ status: 'active', statusChangedAt: null, frozenSince: null });
    expect(await v.audits()).toHaveLength(0);
  });

  it('read_only at T1 then suspended at T2: offline work counts only up to T1, the first freeze', async () => {
    // Read-only at 10:00, suspended at 12:00. Tracking stopped at 10:00: work done after it,
    // even before the suspension, happened while the company was already frozen.
    const w = await world(db);
    const a = await w.member();
    const T1 = at('2026-11-05T10:00:00Z');
    const T2 = NOW;
    await w.set('read_only', T1);
    await w.set('suspended', T2);
    expect(await w.companyRow()).toMatchObject({ status: 'suspended', statusChangedAt: T2, frozenSince: T1 });

    // A laptop offline since 08:00 sends its queue at 13:00.
    const viewer = viewerFor(a, { companyStatus: 'suspended', companyFrozenSince: T1 });
    const after = new Date(T2.getTime() + HOUR);
    const closed = (startedAt: string, endedAt: string): EntryUpsert => ({
      projectId: w.project.id,
      taskId: null,
      startedAt,
      endedAt,
      source: 'desktop',
    });
    const before = await upsertEntry(db, viewer, randomUUID(), closed('2026-11-05T08:00:00Z', '2026-11-05T09:30:00Z'), after);
    expect(before.endedAt).toBe('2026-11-05T09:30:00.000Z');
    // ends between T1 and T2: refused
    await expectCode(
      upsertEntry(db, viewer, randomUUID(), closed('2026-11-05T10:30:00Z', '2026-11-05T11:00:00Z'), after),
      'company_read_only',
      403,
    );
    // also for a request whose viewer was read before any of it: the database's freeze decides
    await expectCode(
      upsertEntry(db, viewerFor(a), randomUUID(), closed('2026-11-05T10:30:00Z', '2026-11-05T11:00:00Z'), after),
      'company_read_only',
      403,
    );
    // blocks too: the 09:20 slot is stored; the 10:30 slot (over by T2, not by T1) is refused
    const block = (blockStart: string) => ({
      entryId: before.id,
      blockStart,
      trackedSeconds: 600,
      activeSeconds: 300,
      keyboardSeconds: 100,
      mouseSeconds: 200,
      idleSeconds: 0,
      apps: [],
    });
    expect(await recordBlocks(db, viewer, [block('2026-11-05T09:20:00Z'), block('2026-11-05T10:30:00Z')], after)).toEqual({
      accepted: 1,
      rejected: [{ index: 1, code: 'company_read_only' }],
    });
  });

  it('back to active clears the freeze; the next freeze starts its own', async () => {
    const w = await world(db);
    const T1 = at('2026-11-05T09:00:00Z');
    const T2 = at('2026-11-05T10:00:00Z');
    const T3 = at('2026-11-05T11:00:00Z');
    await w.set('suspended', T1);
    expect(await w.companyRow()).toMatchObject({ statusChangedAt: T1, frozenSince: T1 });
    await w.set('active', T2);
    expect(await w.companyRow()).toMatchObject({ status: 'active', statusChangedAt: T2, frozenSince: null });
    await w.set('read_only', T3);
    expect(await w.companyRow()).toMatchObject({ status: 'read_only', statusChangedAt: T3, frozenSince: T3 });
    // read_only ↔ suspended keeps it
    const T4 = NOW;
    const T5 = new Date(NOW.getTime() + HOUR);
    await w.set('suspended', T4);
    await w.set('read_only', T5);
    expect(await w.companyRow()).toMatchObject({ status: 'read_only', statusChangedAt: T5, frozenSince: T3 });
  });

  it('a timer started a little ahead of the server clock ends 1 s after its start', async () => {
    // A device clock 2 minutes fast: the entry starts after `now`, and no entry ends at or before
    // its start (time_entries_end_after_start). Deactivating a member closes it the same way.
    const w = await world(db);
    const a = await w.member();
    const ahead = await w.entry(a, '2026-11-05T12:02:00Z', null);
    await w.set('suspended');
    expect(await w.row(ahead)).toMatchObject({ endedAt: at('2026-11-05T12:02:01Z'), closedReason: 'status' });
  });

  it("a device's earlier offline stop still shortens a status-closed entry, once", async () => {
    const w = await world(db);
    const a = await w.member();
    const viewer = viewerFor(a);
    const id = randomUUID();
    const start: EntryUpsert = {
      projectId: w.project.id,
      taskId: null,
      startedAt: '2026-11-05T08:00:00Z',
      endedAt: null,
      source: 'desktop',
    };
    await upsertEntry(db, viewer, id, start, at('2026-11-05T08:00:30Z'));
    await w.set('suspended'); // closes it at 12:00
    const frozen = { ...viewer, companyStatus: 'suspended' as const, companyFrozenSince: NOW };
    const after = new Date(NOW.getTime() + 3 * HOUR);

    // The laptop stopped at 11:15 while offline; its queued stop arrives after the suspension.
    const stop = { ...start, endedAt: '2026-11-05T11:15:00Z' };
    const stopped = await upsertEntry(db, frozen, id, stop, after);
    expect(stopped).toMatchObject({ id, endedAt: '2026-11-05T11:15:00.000Z' });
    expect(await w.row(id)).toMatchObject({ endedAt: at('2026-11-05T11:15:00Z'), closedReason: 'device' });
    // A retry is the same answer; another stop is closed for good, and so is one past the change.
    expect(await upsertEntry(db, frozen, id, stop, after)).toEqual(stopped);
    await expectCode(upsertEntry(db, frozen, id, { ...start, endedAt: '2026-11-05T11:00:00Z' }, after), 'entry_closed', 409);
    expect((await w.row(id)).endedAt).toEqual(at('2026-11-05T11:15:00Z'));
  });

  it('a stop later than the change never extends a status-closed entry', async () => {
    const w = await world(db);
    const a = await w.member();
    const viewer = viewerFor(a);
    const id = await w.entry(a, '2026-11-05T08:00:00Z', null);
    await w.set('read_only');
    const frozen = { ...viewer, companyStatus: 'read_only' as const, companyFrozenSince: NOW };
    const start: EntryUpsert = {
      projectId: w.project.id,
      taskId: null,
      startedAt: '2026-11-05T08:00:00Z',
      endedAt: '2026-11-05T12:30:00Z',
      source: 'desktop',
    };
    await expectCode(upsertEntry(db, frozen, id, start, new Date(NOW.getTime() + HOUR)), 'entry_closed', 409);
    expect(await w.row(id)).toMatchObject({ endedAt: NOW, closedReason: 'status' });
  });

  it('a write whose viewer was read before the change still meets it', async () => {
    // The request's viewer says active (read before the seller's change committed); the write
    // re-reads the status under the member's lock, so it can't start a timer after the change.
    const w = await world(db);
    const a = await w.member();
    const id = await w.entry(a, '2026-11-05T08:00:00Z', null);
    const stale = viewerFor(a); // active, no change instant
    await w.set('suspended');
    const after = new Date(NOW.getTime() + HOUR);

    const fresh: EntryUpsert = {
      projectId: w.project.id,
      taskId: null,
      startedAt: '2026-11-05T12:30:00Z',
      endedAt: null,
      source: 'desktop',
    };
    await expectCode(upsertEntry(db, stale, randomUUID(), fresh, after), 'company_read_only', 403);
    await expectCode(
      upsertEntry(db, stale, randomUUID(), { ...fresh, endedAt: '2026-11-05T12:45:00Z' }, after),
      'company_read_only',
      403,
    );
    expect(await getRunningEntry(db, stale)).toBeNull();

    const block = (blockStart: string) => ({
      entryId: id,
      blockStart,
      trackedSeconds: 600,
      activeSeconds: 300,
      keyboardSeconds: 100,
      mouseSeconds: 200,
      idleSeconds: 0,
      apps: [],
    });
    expect(await recordBlocks(db, stale, [block('2026-11-05T11:40:00Z'), block('2026-11-05T11:50:00Z')], after)).toEqual({
      accepted: 2,
      rejected: [],
    });
    await expectCode(recordBlocks(db, stale, [block('2026-11-05T12:00:00Z')], after), 'company_read_only', 403);
  });
});

describe('the locks a status change takes (code path, on PGlite)', () => {
  const COMPANY_LOCK = /^select .+ from "companies" where "companies"\."id" = \$1 for no key update/;
  const MEMBER_LOCK = /^select pg_advisory_xact_lock\(hashtext\(\$1\)\) -- \["tracking:([0-9a-f-]+)"\]$/;
  const CLOSE = /^update "time_entries" set/;

  it("locks the company row, then every member's tracking lock, before it closes anything", async () => {
    const { db, log, close } = await recordingDb({ params: true });
    try {
      const w = await world(db);
      const [a, b] = [await w.member(), await w.member()];
      const gone = await insertMembership(db, w.company.id, (await insertUser(db)).id, 'employee', 'deactivated');
      await w.entry(a, '2026-11-05T08:00:00Z', null);
      log.length = 0;
      await w.set('suspended');

      const begin = log.indexOf('BEGIN');
      const end = log.indexOf('COMMIT');
      expect(begin).toBe(0);
      const inTx = log.slice(begin + 1, end);
      expect(inTx[0]).toMatch(COMPANY_LOCK);
      const locked = inTx.flatMap((q) => MEMBER_LOCK.exec(q)?.[1] ?? []);
      // every member, deactivated ones included, each once and in id order (no deadlock between changes)
      expect(locked).toEqual([a.id, b.id, gone.id].sort());
      const lastLock = inTx.findLastIndex((q) => MEMBER_LOCK.test(q));
      const firstClose = inTx.findIndex((q) => CLOSE.test(q));
      expect(firstClose).toBeGreaterThan(lastLock);
      expect(log.slice(end + 1)).toEqual([]);
    } finally {
      await close();
    }
  });

  it('a tracking write reads the status after it takes the member lock', async () => {
    const { db, log, close } = await recordingDb({ params: true });
    try {
      const w = await world(db);
      const a = await w.member();
      const viewer = viewerFor(a);
      log.length = 0;
      const entry: EntryUpsert = {
        projectId: w.project.id,
        taskId: null,
        startedAt: '2026-11-05T11:00:00Z',
        endedAt: null,
        source: 'desktop',
      };
      await upsertEntry(db, viewer, randomUUID(), entry, NOW);
      const begin = log.indexOf('BEGIN');
      const inTx = log.slice(begin + 1, log.indexOf('COMMIT'));
      expect(inTx[0]).toMatch(MEMBER_LOCK);
      expect(inTx[1]).toMatch(/^select "status", "frozen_since" from "companies" where "companies"\."id" = \$1/);
    } finally {
      await close();
    }
  });
});


const PG_URL = process.env.QUART_TEST_POSTGRES_URL;

/** 'pending' while `p` hasn't settled after `ms`: it is waiting on a lock. */
const stillWaiting = (p: Promise<unknown>, ms = 400) =>
  Promise.race([
    p.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise((resolve) => setTimeout(() => resolve('pending'), ms)),
  ]);

describe.runIf(PG_URL)('a status change racing a tracking write, on PostgreSQL (QUART_TEST_POSTGRES_URL)', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createDb(PG_URL!);
    await runMigrations(db);
  });
  afterEach(async () => {
    await closeDb(db);
  });

  it('a timer started just before the change commits is closed by it, not left running', async () => {
    const { default: postgres } = await import('postgres');
    const w = await world(db);
    const a = await w.member();
    const device = postgres(PG_URL!, { max: 1 });
    try {
      const id = randomUUID();
      let change: Promise<void> | undefined;
      // What upsertEntry does for a new timer: the member's lock, the status read (still active),
      // then the insert. The seller suspends the company before it commits.
      await device.begin(async (sql) => {
        await sql`select pg_advisory_xact_lock(hashtext(${`tracking:${a.id}`}))`;
        expect((await sql`select status from companies where id = ${w.company.id}`)[0]!.status).toBe('active');
        await sql`
          insert into time_entries (id, company_id, membership_id, project_id, started_at, source, work_day)
          values (${id}, ${w.company.id}, ${a.id}, ${w.project.id}, ${'2026-11-05T11:59:00Z'}, 'desktop', '2026-11-05')`;
        change = w.set('suspended');
        // the change waits for the member's lock: it can't miss this timer
        expect(await stillWaiting(change)).toBe('pending');
      });
      await change;
      expect(await w.row(id)).toMatchObject({ endedAt: NOW, closedReason: 'status' });
      expect((await w.audits()).map((r) => r.meta)).toEqual([{ from: 'active', to: 'suspended', closedEntries: 1 }]);
    } finally {
      await device.end();
    }
  });

  it('a write waiting for the member lock while the status changes reads the new status after it', async () => {
    const { default: postgres } = await import('postgres');
    const w = await world(db);
    const a = await w.member();
    const stale = viewerFor(a); // read before the change: active
    const seller = postgres(PG_URL!, { max: 1 });
    try {
      let write: Promise<unknown> | undefined;
      await seller.begin(async (sql) => {
        // the change holds the member's lock while it commits the new status
        await sql`select pg_advisory_xact_lock(hashtext(${`tracking:${a.id}`}))`;
        await sql`update companies set status = 'suspended', status_changed_at = ${NOW.toISOString()}, frozen_since = ${NOW.toISOString()} where id = ${w.company.id}`;
        const entry: EntryUpsert = {
          projectId: w.project.id,
          taskId: null,
          startedAt: '2026-11-05T12:05:00Z',
          endedAt: null,
          source: 'desktop',
        };
        write = upsertEntry(db, stale, randomUUID(), entry, new Date(NOW.getTime() + 10 * MIN));
        expect(await stillWaiting(write)).toBe('pending');
      });
      await expectCode(write!, 'company_read_only', 403);
      expect(await getRunningEntry(db, stale)).toBeNull();
    } finally {
      await seller.end();
    }
  });
});
