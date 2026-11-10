import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlockUpload, EntryDto, EntryUpsert, MeResponse } from '@quart/shared';
import { POST as deviceLoginPOST } from '@/app/api/v1/auth/device-login/route';
import { POST as blocksPOST } from '@/app/api/v1/blocks/route';
import { GET as entryGET, PUT as entryPUT } from '@/app/api/v1/entries/[id]/route';
import { GET as runningGET } from '@/app/api/v1/entries/running/route';
import { GET as screenshotsGET, POST as screenshotsPOST } from '@/app/api/v1/screenshots/route';
import { DELETE as screenshotDELETE } from '@/app/api/v1/screenshots/[id]/route';
import { POST as uploadUrlPOST } from '@/app/api/v1/screenshots/upload-url/route';
import { GET as summaryGET } from '@/app/api/v1/me/summary/route';
import { PUT as objectPUT } from '@/app/api/v1/uploads/[token]/route';
import { setObjectStoreForTests } from '@/server/storage/object-store';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { POST as heartbeatPOST } from '@/app/api/v1/heartbeat/route';
import { GET as meGET } from '@/app/api/v1/me/route';
import { hashPassword } from '@/server/auth/password';
import { createSession } from '@/server/auth/sessions';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { activityBlocks, companies, memberships, presence, projects, sessions, timeEntries } from '@/server/db/schema';
import { MAX_BODY_BYTES, apiRoute, withDevice } from '@/server/http';
import { AppError } from '@/server/errors';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';

const BASE = 'http://localhost/api/v1';
const PASSWORD = 'pw-12345';
const TEN_MIN = 600_000;

function req(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
): Request {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) body = JSON.stringify(opts.body);
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${BASE}${path}`, { method, headers, body });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(await res.json()).toEqual({ error });
}

describe('api routes', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
    setDbForTests(db);
  });
  afterEach(async () => {
    resetDbForTests();
    await closeDb(db);
    vi.restoreAllMocks();
  });

  async function account(status: 'active' | 'deactivated' = 'active') {
    const company = await insertCompany(db, { name: 'Atlas' });
    const user = await insertUser(db, {
      email: 'sara@example.com',
      name: 'Sara',
      passwordHash: await hashPassword(PASSWORD),
    });
    const membership = await insertMembership(db, company.id, user.id, 'employee', status);
    const [project] = await db.insert(projects).values({ companyId: company.id, name: 'Website' }).returning();
    return { company, user, membership, project: project! };
  }

  const loginBody = {
    email: 'sara@example.com',
    password: PASSWORD,
    deviceName: 'Sara laptop',
    platform: 'macos',
  };

  async function login(): Promise<{ token: string; me: MeResponse }> {
    const res = await deviceLoginPOST(req('POST', '/auth/device-login', { body: loginBody }));
    expect(res.status).toBe(200);
    return res.json();
  }

  /** The authenticated endpoints, each called with no body problems. */
  const authed = (token?: string) => [
    () => meGET(req('GET', '/me', { token })),
    () => runningGET(req('GET', '/entries/running', { token })),
    () => entryPUT(req('PUT', `/entries/${randomUUID()}`, { token, body: {} }), ctx(randomUUID())),
    () => entryGET(req('GET', `/entries/${randomUUID()}`, { token }), ctx(randomUUID())),
    () => heartbeatPOST(req('POST', '/heartbeat', { token, body: { platform: 'macos' } })),
    () => blocksPOST(req('POST', '/blocks', { token, body: { blocks: [] } })),
    () => uploadUrlPOST(req('POST', '/screenshots/upload-url', { token, body: {} })),
    () => screenshotsPOST(req('POST', '/screenshots', { token, body: {} })),
    () => screenshotsGET(req('GET', '/screenshots?day=2026-11-05', { token })),
    () => screenshotDELETE(req('DELETE', `/screenshots/${randomUUID()}`, { token }), ctx(randomUUID())),
    () => summaryGET(req('GET', '/me/summary', { token })),
  ];

  it('no token → 401 {error:unauthorized}', async () => {
    await account();
    for (const call of authed()) await expectError(await call(), 401, 'unauthorized');
    for (const call of authed('not-a-real-token')) await expectError(await call(), 401, 'unauthorized');
    const basic = await meGET(req('GET', '/me', { headers: { authorization: 'Basic c2FyYTpwdw==' } }));
    await expectError(basic, 401, 'unauthorized');
  });

  it('device-login returns token and me', async () => {
    const { user, membership, company, project } = await account();
    const { token, me } = await login();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(me).toMatchObject({
      user: { id: user.id, name: 'Sara', email: 'sara@example.com', locale: 'fr' },
      membership: { id: membership.id, role: 'employee' },
      company: { id: company.id, name: 'Atlas', status: 'active' },
      projects: [{ id: project.id, name: 'Website', tasks: [] }],
    });
    const [session] = await db.select().from(sessions);
    expect(session).toMatchObject({ kind: 'device', deviceName: 'Sara laptop', platform: 'macos' });

    const res = await meGET(req('GET', '/me', { token }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(me);
  });

  it('wrong credentials → the same 401 for unknown email and wrong password', async () => {
    await account();
    const wrongPassword = await deviceLoginPOST(
      req('POST', '/auth/device-login', { body: { ...loginBody, password: 'nope-nope' } }),
    );
    const unknownEmail = await deviceLoginPOST(
      req('POST', '/auth/device-login', { body: { ...loginBody, email: 'ghost@example.com' } }),
    );
    await expectError(wrongPassword, 401, 'unauthorized');
    await expectError(unknownEmail, 401, 'unauthorized');
    expect(await db.select().from(sessions)).toHaveLength(0);
  });

  it("deactivated member's device token → 401", async () => {
    const { membership } = await account();
    const { token } = await login();
    await db.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.id, membership.id));
    for (const call of authed(token)) await expectError(await call(), 401, 'unauthorized');
  });

  it('a deactivated member cannot device-login and keeps no session', async () => {
    await account('deactivated');
    const res = await deviceLoginPOST(req('POST', '/auth/device-login', { body: loginBody }));
    await expectError(res, 401, 'unauthorized');
    expect(await db.select().from(sessions)).toHaveLength(0);
  });

  it("a suspended company's member gets exactly what the desktop maps: 403 {error:company_suspended}", async () => {
    const { company } = await account();
    await db.update(companies).set({ status: 'suspended', statusChangedAt: new Date() }).where(eq(companies.id, company.id));
    const res = await deviceLoginPOST(req('POST', '/auth/device-login', { body: loginBody }));
    await expectError(res, 403, 'company_suspended');
    expect(await db.select().from(sessions)).toHaveLength(0);
  });

  it('a web session token is rejected by the device API', async () => {
    const { user } = await account();
    const web = await createSession(db, user.id, { kind: 'web', now: new Date() });
    for (const call of authed(web.token)) await expectError(await call(), 401, 'unauthorized');
    const device = await createSession(db, user.id, { kind: 'device', now: new Date() });
    expect((await meGET(req('GET', '/me', { token: device.token }))).status).toBe(200);
  });

  it('bad body → 422 {error:validation}', async () => {
    const { project } = await account();
    const { token } = await login();
    const id = randomUUID();
    const put = (r: Request, entryId: string = id) => entryPUT(r, ctx(entryId));
    const good: EntryUpsert = {
      projectId: project.id,
      taskId: null,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      endedAt: null,
      source: 'desktop',
    };
    const { projectId: _omit, ...missingProject } = good;
    await expectError(await put(req('PUT', `/entries/${id}`, { token, body: missingProject })), 422, 'validation');
    await expectError(await put(req('PUT', `/entries/${id}`, { token, raw: '{"projectId":' })), 422, 'validation');
    await expectError(await put(req('PUT', `/entries/${id}`, { token })), 422, 'validation'); // no body
    await expectError(await put(req('PUT', '/entries/abc', { token, body: good }), 'abc'), 422, 'validation');
    await expectError(
      await heartbeatPOST(req('POST', '/heartbeat', { token, body: { platform: 'linux' } })),
      422,
      'validation',
    );
    await expectError(
      await deviceLoginPOST(req('POST', '/auth/device-login', { body: { email: 'sara@example.com' } })),
      422,
      'validation',
    );
    await expectError(
      await deviceLoginPOST(req('POST', '/auth/device-login', { raw: 'not json' })),
      422,
      'validation',
    );
    // and the good one goes through
    expect((await put(req('PUT', `/entries/${id}`, { token, body: good }))).status).toBe(200);
  });

  it('tracking over HTTP: start, block, heartbeat, stop', async () => {
    const { project, membership } = await account();
    const { token } = await login();
    const startMs = Math.floor((Date.now() - 30 * 60_000) / TEN_MIN) * TEN_MIN;
    const id = randomUUID();
    const start: EntryUpsert = {
      projectId: project.id,
      taskId: null,
      startedAt: new Date(startMs).toISOString(),
      endedAt: null,
      source: 'desktop',
    };

    const putRes = await entryPUT(req('PUT', `/entries/${id}`, { token, body: start }), ctx(id));
    expect(putRes.status).toBe(200);
    const dto = (await putRes.json()) as EntryDto;
    expect(dto).toMatchObject({ id, projectId: project.id, endedAt: null, source: 'desktop' });
    expect(dto.workDay).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const running = await runningGET(req('GET', '/entries/running', { token }));
    expect(await running.json()).toEqual({ entry: dto });

    const block: BlockUpload = {
      entryId: id,
      blockStart: new Date(startMs).toISOString(),
      trackedSeconds: 600,
      activeSeconds: 500,
      keyboardSeconds: 200,
      mouseSeconds: 450,
      idleSeconds: 0,
      apps: [{ kind: 'domain', name: 'https://mail.google.com/mail/u/0', seconds: 300 }],
    };
    const blocksRes = await blocksPOST(req('POST', '/blocks', { token, body: { blocks: [block] } }));
    expect(blocksRes.status).toBe(200);
    expect(await blocksRes.json()).toEqual({ accepted: 1, rejected: [] });
    expect(await db.select().from(activityBlocks)).toHaveLength(1);

    const hb = await heartbeatPOST(req('POST', '/heartbeat', { token, body: { platform: 'macos' } }));
    expect(hb.status).toBe(200);
    expect(await hb.json()).toEqual({ ok: true });
    expect((await db.select().from(presence))[0]).toMatchObject({ membershipId: membership.id, platform: 'macos' });

    const endedAt = new Date().toISOString();
    const stop = await entryPUT(req('PUT', `/entries/${id}`, { token, body: { ...start, endedAt } }), ctx(id));
    const stopped = (await stop.json()) as EntryDto;
    expect(stopped.endedAt).toBe(endedAt);
    expect(await (await runningGET(req('GET', '/entries/running', { token }))).json()).toEqual({ entry: null });

    // a stale start gets the closed entry back; changing a closed entry is a conflict
    const stale = await entryPUT(req('PUT', `/entries/${id}`, { token, body: start }), ctx(id));
    expect(stale.status).toBe(200);
    expect(await stale.json()).toEqual(stopped);
    const edit = { ...start, endedAt: new Date(startMs + TEN_MIN).toISOString() };
    await expectError(await entryPUT(req('PUT', `/entries/${id}`, { token, body: edit }), ctx(id)), 409, 'entry_closed');

    // GET reads the entry back as stored
    const got = await entryGET(req('GET', `/entries/${id}`, { token }), ctx(id));
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(stopped);
    const unknown = randomUUID();
    await expectError(await entryGET(req('GET', `/entries/${unknown}`, { token }), ctx(unknown)), 404, 'not_found');
    await expectError(await entryGET(req('GET', '/entries/nope', { token }), ctx('nope')), 422, 'validation');
  });

  it('blocks over HTTP: each block accepted or rejected by index, 200', async () => {
    const { project } = await account();
    const { token } = await login();
    const startMs = Math.floor((Date.now() - 60 * 60_000) / TEN_MIN) * TEN_MIN;
    const id = randomUUID();
    const entry: EntryUpsert = {
      projectId: project.id,
      taskId: null,
      startedAt: new Date(startMs).toISOString(),
      endedAt: new Date(startMs + 2 * TEN_MIN).toISOString(),
      source: 'desktop',
    };
    expect((await entryPUT(req('PUT', `/entries/${id}`, { token, body: entry }), ctx(id))).status).toBe(200);
    const block = (i: number, entryId = id): BlockUpload => ({
      entryId,
      blockStart: new Date(startMs + i * TEN_MIN).toISOString(),
      trackedSeconds: 600,
      activeSeconds: 300,
      keyboardSeconds: 100,
      mouseSeconds: 250,
      idleSeconds: 0,
      apps: [],
    });
    const res = await blocksPOST(
      req('POST', '/blocks', {
        token,
        body: { blocks: [block(0), block(2), block(1), block(3, randomUUID()), block(30)] },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      accepted: 2,
      rejected: [
        { index: 1, code: 'block_outside_entry' },
        { index: 3, code: 'not_found' },
        { index: 4, code: 'validation' },
      ],
    });
    expect(await db.select().from(activityBlocks)).toHaveLength(2);
  });

  it('service errors keep their code and status', async () => {
    const { company } = await account();
    const { token } = await login();
    const id = randomUUID();
    const body: EntryUpsert = {
      projectId: randomUUID(),
      taskId: null,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      endedAt: null,
      source: 'desktop',
    };
    await expectError(await entryPUT(req('PUT', `/entries/${id}`, { token, body }), ctx(id)), 404, 'not_found');

    await db.update(companies).set({ status: 'read_only' }).where(eq(companies.id, company.id));
    await expectError(await entryPUT(req('PUT', `/entries/${id}`, { token, body }), ctx(id)), 403, 'company_read_only');
    await expectError(
      await blocksPOST(req('POST', '/blocks', { token, body: { blocks: [] } })),
      403,
      'company_read_only',
    );
    // a read-only company can still sign in, read and send presence
    expect((await meGET(req('GET', '/me', { token }))).status).toBe(200);
    expect((await runningGET(req('GET', '/entries/running', { token }))).status).toBe(200);
    expect((await heartbeatPOST(req('POST', '/heartbeat', { token, body: { platform: 'edge' } }))).status).toBe(200);
  });

  it('body over 256 KB → 422', async () => {
    await account();
    const { token } = await login();
    expect(MAX_BODY_BYTES).toBe(256 * 1024);
    const huge = JSON.stringify({ blocks: [], pad: 'x'.repeat(MAX_BODY_BYTES) });
    await expectError(await blocksPOST(req('POST', '/blocks', { token, raw: huge })), 422, 'validation');
    // a lying content-length doesn't help: the stream itself is capped
    await expectError(
      await blocksPOST(req('POST', '/blocks', { token, raw: huge, headers: { 'content-length': '10' } })),
      422,
      'validation',
    );
    const big = await deviceLoginPOST(
      req('POST', '/auth/device-login', { raw: JSON.stringify({ ...loginBody, pad: 'x'.repeat(MAX_BODY_BYTES) }) }),
    );
    await expectError(big, 422, 'validation');
    // just under the cap is parsed normally (and the extra key is ignored)
    const fits = JSON.stringify({ blocks: [], pad: 'x'.repeat(MAX_BODY_BYTES - 100) });
    expect((await blocksPOST(req('POST', '/blocks', { token, raw: fits }))).status).toBe(200);
  });

  it('more than 50 blocks or 100 apps → 422', async () => {
    const { project } = await account();
    const { token } = await login();
    const startMs = Math.floor((Date.now() - 20 * 3_600_000) / TEN_MIN) * TEN_MIN;
    const id = randomUUID();
    const entry: EntryUpsert = {
      projectId: project.id,
      taskId: null,
      startedAt: new Date(startMs).toISOString(),
      endedAt: null,
      source: 'desktop',
    };
    expect((await entryPUT(req('PUT', `/entries/${id}`, { token, body: entry }), ctx(id))).status).toBe(200);
    const block = (i: number, apps = 1): BlockUpload => ({
      entryId: id,
      blockStart: new Date(startMs + i * TEN_MIN).toISOString(),
      trackedSeconds: 600,
      activeSeconds: 0,
      keyboardSeconds: 0,
      mouseSeconds: 0,
      idleSeconds: 600,
      apps: Array.from({ length: apps }, (_, j) => ({ kind: 'app' as const, name: `a${j}`, seconds: 1 })),
    });
    const post = (blocks: BlockUpload[]) => blocksPOST(req('POST', '/blocks', { token, body: { blocks } }));
    await expectError(await post(Array.from({ length: 51 }, (_, i) => block(i))), 422, 'validation');
    await expectError(await post([block(0, 101)]), 422, 'validation');
    expect(await (await post(Array.from({ length: 50 }, (_, i) => block(i)))).json()).toEqual({ accepted: 50, rejected: [] });
    expect(await (await post([block(0, 100)])).json()).toEqual({ accepted: 1, rejected: [] });
  });

it('screenshots over HTTP: upload-url, PUT, register, list, summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'quart-routes-objects-'));
    process.env.STORAGE_DRIVER = 'local';
    process.env.STORAGE_LOCAL_DIR = dir;
    process.env.STORAGE_SIGNING_SECRET = 'test-secret';
    setObjectStoreForTests(null);
    try {
      const { company, membership, project } = await account();
      const { token } = await login();
      await db.update(companies).set({ screenshotsPer10Min: 2, status: 'active' }).where(eq(companies.id, company.id));
      const now = Date.now();
      const entryId = randomUUID();
      const started = new Date(now - 40 * 60_000).toISOString();
      const put = await entryPUT(
        req('PUT', `/entries/${entryId}`, {
          token,
          body: { projectId: project.id, taskId: null, startedAt: started, endedAt: null, source: 'desktop' },
        }),
        ctx(entryId),
      );
      expect(put.status).toBe(200);
      const blockMs = Math.floor((now - 20 * 60_000) / TEN_MIN) * TEN_MIN;
      const body = {
        screenshotId: randomUUID(),
        blockStart: new Date(blockMs).toISOString(),
        takenAt: new Date(blockMs + 90_000).toISOString(),
        bytes: 5,
        thumbBytes: 3,
      };
      // register before the objects exist
      const early = await screenshotsPOST(
        req('POST', '/screenshots', { token, body: { ...body, blurred: false, bytes: undefined, thumbBytes: undefined } }),
      );
      await expectError(early, 422, 'validation');

      const up = await uploadUrlPOST(req('POST', '/screenshots/upload-url', { token, body }));
      expect(up.status).toBe(200);
      const links = (await up.json()) as { upload: { url: string; headers: Record<string, string> }; thumbUpload: { url: string; headers: Record<string, string> } };
      for (const [link, size] of [[links.upload, 5], [links.thumbUpload, 3]] as const) {
        const tokenPart = link.url.slice(link.url.lastIndexOf('/') + 1);
        const res = await objectPUT(
          new Request(link.url, { method: 'PUT', body: new Uint8Array(size).fill(1), headers: link.headers }),
          { params: Promise.resolve({ token: tokenPart }) },
        );
        expect(res.status).toBeLessThan(300);
      }
      const reg = await screenshotsPOST(
        req('POST', '/screenshots', {
          token,
          body: { screenshotId: body.screenshotId, blockStart: body.blockStart, takenAt: body.takenAt, blurred: true },
        }),
      );
      expect(reg.status).toBe(200);
      const dto = await reg.json();
      expect(dto).toMatchObject({ id: body.screenshotId, blurred: true, takenAt: body.takenAt, deletable: true });
      expect(dto.thumbUrl).toContain('/api/v1/files/');

      const [entry] = await db.select().from(timeEntries).where(eq(timeEntries.id, entryId));
      const list = await screenshotsGET(req('GET', `/screenshots?day=${entry!.workDay}`, { token }));
      expect((await list.json()).map((s: { id: string }) => s.id)).toEqual([body.screenshotId]);
      const bad = await screenshotsGET(req('GET', '/screenshots?day=garbage', { token }));
      await expectError(bad, 422, 'validation');

      const sum = await summaryGET(req('GET', '/me/summary', { token }));
      expect(sum.status).toBe(200);
      const summary = await sum.json();
      expect(summary.today.workDay).toBe(entry!.workDay);
      expect(summary.today.workedSeconds).toBeGreaterThanOrEqual(2400);
      expect(summary.week.workedSeconds).toBeGreaterThanOrEqual(2400);

      // deleting it removes its slot from the running entry, which goes on under a new id
      const del = (id: string) => screenshotDELETE(req('DELETE', `/screenshots/${id}`, { token }), ctx(id));
      const res = await del(body.screenshotId);
      expect(res.status).toBe(200);
      const removed = await res.json();
      expect(removed.removedSeconds).toBe(600);
      expect(removed.entries.map((e: EntryDto) => e.endedAt)).toEqual([body.blockStart, null]);
      expect(removed.runningEntryId).toBe(removed.entries[1].id);
      expect(removed.deletedEntryIds).toEqual([]);
      expect(removed.runningEntryId).not.toBe(entryId);
      const after = await screenshotsGET(req('GET', `/screenshots?day=${entry!.workDay}`, { token }));
      expect(await after.json()).toEqual([]);
      await expectError(await del(body.screenshotId), 404, 'not_found');
      await expectError(await del('nope'), 422, 'validation');
      void membership;
    } finally {
      setObjectStoreForTests(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('unexpected errors → 500 {error:internal} without details', async () => {
    const { user } = await account();
    const { token } = await createSession(db, user.id, { kind: 'device', now: new Date() });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const boom = withDevice(async () => {
      throw new Error('relation "secret_table" does not exist');
    });
    const res = await boom(req('GET', '/x', { token }));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: 'internal' });
    expect(text).not.toContain('secret');
    expect(log).toHaveBeenCalled();

    const publicBoom = apiRoute(async () => {
      throw new TypeError('x is undefined');
    });
    await expectError(await publicBoom(req('GET', '/x')), 500, 'internal');

    // AppError thrown from a handler keeps its code and status
    const conflict = withDevice(async () => {
      throw new AppError('overlap', 409);
    });
    await expectError(await conflict(req('GET', '/x', { token })), 409, 'overlap');
  });
});
