/**
 * Signing in the desktop app through the browser (the Rust desktop's design §4): the `/connect`
 * page and its action, which approve a computer and make a single-use code, and
 * `POST /api/v1/auth/device-code`, which trades that code and the app's own secret for a device
 * key. Everything runs against the fake Clerk.
 */
import { createHash, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { NextRequest, type NextFetchEvent } from 'next/server';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t, type DeviceLoginResponse } from '@quart/shared';

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers({ 'accept-language': 'fr-FR' }),
}));
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof import('next/navigation')>()),
  redirect: (url: string) => {
    throw Object.assign(new Error(`redirect to ${url}`), { redirectedTo: url, digest: 'NEXT_REDIRECT;' });
  },
}));

import nextConfig from '../next.config';
import { connectDeviceAction, logoutToConnectAction } from '@/app/(auth)/actions';
import ConnectPage from '@/app/(auth)/connect/page';
import DonePage from '@/app/(auth)/connect/done/page';
import { connectPath, loginPath, type ConnectRequest } from '@/app/(auth)/connect/request';
import LoginPage from '@/app/(auth)/login/page';
import { POST as codePOST } from '@/app/api/v1/auth/device-code/route';
import { GET as meGET } from '@/app/api/v1/me/route';
import proxy from '@/proxy';
import { setClerkForTests } from '@/server/auth/clerk';
import { createFakeClerk, type FakeClerk } from '@/server/auth/clerk-fake';
import { handleClerkEvent } from '@/server/clerk-webhooks';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { companies, deviceCodes, memberships, sessions, users } from '@/server/db/schema';
import { DEVICE_CODE_MS, createDeviceCode, exchangeDeviceCode } from '@/server/device-codes';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership, insertUser } from './helpers/factories';

const sha256 = (text: string, as: 'hex' | 'base64url') => createHash('sha256').update(text).digest(as);
const secret = () => randomBytes(32).toString('base64url');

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

/** Sara, a member of Atlas, signed in on the web unless `signedIn` is false. */
async function sara(opts: { signedIn?: boolean; status?: 'active' | 'deactivated'; company?: Partial<typeof companies.$inferInsert> } = {}) {
  const account = clerk.addUser({ id: 'user_sara', email: 'sara@example.com', name: 'Sara Mansour' });
  const company = await insertCompany(db, { name: 'Atlas', ...opts.company });
  const user = await insertUser(db, { email: 'sara@example.com', name: 'Sara Mansour', clerkUserId: account.id });
  const membership = await insertMembership(db, company.id, user.id, 'employee', opts.status ?? 'active');
  if (opts.signedIn !== false) clerk.signIn(account.id);
  return { account, company, user, membership };
}

/** What the desktop app keeps (the verifier) and puts in the address. */
function attempt(over: Partial<ConnectRequest> = {}): { verifier: string; request: ConnectRequest } {
  const verifier = secret();
  return {
    verifier,
    request: { port: '51234', state: secret(), challenge: sha256(verifier, 'base64url'), device: 'PC-SARA', platform: 'windows', ...over },
  };
}

const exchange = (body: unknown) =>
  codePOST(
    new Request('http://localhost/api/v1/auth/device-code', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );

async function expectError(res: Response, status: number, error: string) {
  expect(res.status, error).toBe(status);
  expect(await res.json()).toEqual({ error });
}

/** What a redirect thrown by next/navigation's (mocked) `redirect` pointed at. */
async function redirectOf(run: () => unknown): Promise<string> {
  try {
    await run();
  } catch (err) {
    const to = (err as { redirectedTo?: string }).redirectedTo;
    if (to) return to;
    throw err;
  }
  throw new Error('expected a redirect');
}

/** Connect, clicked by the account signed in: the code the browser takes to the app. */
async function connect(request: ConnectRequest, userId: string): Promise<string> {
  const res = await connectDeviceAction(request, userId);
  if (!res.code) throw new Error(`no code: ${res.error}`);
  return res.code;
}

const keys = () => db.select().from(sessions);
const codes = () => db.select().from(deviceCodes);

describe('POST /api/v1/auth/device-code', () => {
  it('trades the code and the verifier for a device key and me, for the computer the person approved', async () => {
    const { user, company } = await sara();
    const { verifier, request } = attempt();
    const code = await connect(request, user.id);

    // only hashes are kept, for two minutes
    const [row] = await codes();
    expect(row).toMatchObject({ userId: user.id, codeHash: sha256(code, 'hex'), challenge: request.challenge, deviceName: 'PC-SARA', platform: 'windows' });
    expect(row!.expiresAt.getTime() - Date.now()).toBeGreaterThan(DEVICE_CODE_MS - 30_000);
    expect(row!.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(DEVICE_CODE_MS);
    expect(JSON.stringify(row)).not.toContain(code);
    expect(JSON.stringify(row)).not.toContain(verifier);

    const res = await exchange({ code, verifier });
    expect(res.status).toBe(200);
    const body = (await res.json()) as DeviceLoginResponse;
    expect(Object.keys(body).sort()).toEqual(['me', 'token']);
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.token).not.toBe(code);
    expect(body.me).toMatchObject({ user: { id: user.id, email: 'sara@example.com' }, company: { id: company.id, name: 'Atlas' } });
    expect(await keys()).toMatchObject([{ userId: user.id, kind: 'device', deviceName: 'PC-SARA', platform: 'windows', tokenHash: sha256(body.token, 'hex') }]);
    expect(await codes()).toEqual([]);

    const me = await meGET(new Request('http://localhost/api/v1/me', { headers: { authorization: `Bearer ${body.token}` } }));
    expect(await me.json()).toEqual(body.me);
  });

  it('a code works once, even asked for twice at the same moment', async () => {
    const { user } = await sara();
    const { verifier, request } = attempt();
    const code = await connect(request, user.id);
    const answers = await Promise.all([exchange({ code, verifier }), exchange({ code, verifier })]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 401]);
    await expectError(await exchange({ code, verifier }), 401, 'unauthorized');
    expect(await keys()).toHaveLength(1);
  });

  it('a stolen code tried with another verifier is refused, and spent', async () => {
    const { user } = await sara();
    const { verifier, request } = attempt();
    const code = await connect(request, user.id);
    // the challenge itself, which the address shows, is no verifier either
    await expectError(await exchange({ code, verifier: request.challenge }), 401, 'unauthorized');
    await expectError(await exchange({ code, verifier }), 401, 'unauthorized');
    expect(await keys()).toEqual([]);
  });

  it('another attempt’s verifier does not open this one, and leaves the other code alone', async () => {
    const { user } = await sara();
    const [a, b] = [attempt(), attempt()];
    const codeA = await connect(a.request, user.id);
    const codeB = await connect(b.request, user.id);
    await expectError(await exchange({ code: codeA, verifier: b.verifier }), 401, 'unauthorized');
    expect((await exchange({ code: codeB, verifier: b.verifier })).status).toBe(200);
  });

  it('lasts two minutes to the instant, and an expired code is spent too', async () => {
    const { user } = await sara();
    const now = new Date('2026-12-25T10:00:00Z');
    const at = (ms: number) => new Date(now.getTime() + ms);
    const make = async () => {
      const { verifier, request } = attempt();
      return { verifier, code: await createDeviceCode(db, user.id, { challenge: request.challenge, deviceName: 'PC', platform: 'windows' }, now) };
    };
    expect(await exchangeDeviceCode(db, await make(), at(DEVICE_CODE_MS - 1))).toMatchObject({ me: { user: { id: user.id } } });
    const late = await make();
    await expect(exchangeDeviceCode(db, late, at(DEVICE_CODE_MS))).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
    await expect(exchangeDeviceCode(db, late, now)).rejects.toMatchObject({ code: 'unauthorized', status: 401 });
  });

  it('making a code clears the expired ones, whoever made them', async () => {
    const { user } = await sara();
    const now = new Date();
    const device = { challenge: secret(), deviceName: 'PC', platform: 'windows' as const };
    await createDeviceCode(db, user.id, device, new Date(now.getTime() - DEVICE_CODE_MS));
    await createDeviceCode(db, user.id, device, new Date(now.getTime() - DEVICE_CODE_MS + 1000));
    await createDeviceCode(db, user.id, device, now);
    expect(await codes()).toHaveLength(2);
  });

  it('an account that lost its place between Connect and the exchange gets no key', async () => {
    const { user, membership, company } = await sara();
    const next = async () => {
      const { verifier, request } = attempt();
      return { verifier, code: await connect(request, user.id) };
    };
    const [removed, suspended, gone] = [await next(), await next(), await next()];

    await db.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.id, membership.id));
    await expectError(await exchange(removed), 401, 'unauthorized');
    await db.update(memberships).set({ status: 'active' }).where(eq(memberships.id, membership.id));

    await db.update(companies).set({ status: 'suspended' }).where(eq(companies.id, company.id));
    await expectError(await exchange(suspended), 403, 'company_suspended');
    await db.update(companies).set({ status: 'active' }).where(eq(companies.id, company.id));

    await db.delete(memberships).where(eq(memberships.id, membership.id));
    await expectError(await exchange(gone), 401, 'unauthorized');
    expect(await keys()).toEqual([]);
  });

  it('a Clerk account deleted meanwhile takes its codes with it, a last owner’s included', async () => {
    const { user, membership } = await sara();
    await db.update(memberships).set({ role: 'owner' }).where(eq(memberships.id, membership.id));
    const { verifier, request } = attempt();
    const code = await connect(request, user.id);
    await handleClerkEvent(db, { type: 'user.deleted', userId: 'user_sara' }, new Date());
    await expectError(await exchange({ code, verifier }), 401, 'unauthorized');
    expect(await keys()).toEqual([]);
  });

  it('a read-only company’s member signs in, as with any device key', async () => {
    const { user } = await sara({ company: { status: 'read_only' } });
    const { verifier, request } = attempt();
    expect((await exchange({ code: await connect(request, user.id), verifier })).status).toBe(200);
  });

  it('a body out of its form is 422, an unknown code 401, and nothing of them is logged', async () => {
    const logged = (['log', 'info', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const [code, verifier] = [secret(), secret()];
    for (const body of ['', '{', {}, { code }, { verifier }, { code: `${code}=`, verifier }, { code, verifier: 'short' }, { code: [code], verifier }]) {
      await expectError(await exchange(body), 422, 'validation');
    }
    await expectError(await exchange({ code, verifier }), 401, 'unauthorized');
    expect(logged.flatMap((l) => l.mock.calls)).toEqual([]);
  });

  it('a user who is deleted takes their codes along', async () => {
    const user = await insertUser(db);
    await createDeviceCode(db, user.id, { challenge: secret(), deviceName: 'PC', platform: 'windows' }, new Date());
    await db.delete(users).where(eq(users.id, user.id));
    expect(await codes()).toEqual([]);
  });
});

describe('connectDeviceAction', () => {
  it('checks every value again: a request out of its form makes no code', async () => {
    const { user } = await sara();
    const { request } = attempt();
    for (const over of [{ port: '80' }, { port: '51234@evil.example' }, { state: 'x' }, { challenge: 'x' }, { device: '' }, { device: '\u0000' }, { platform: 'linux' }]) {
      const res = await connectDeviceAction({ ...request, ...over } as ConnectRequest, user.id);
      expect(res, JSON.stringify(over)).toEqual({ error: t('fr', 'auth.connect.invalidLede') });
    }
    expect(await connectDeviceAction(null as never, user.id)).toEqual({ error: t('fr', 'auth.connect.invalidLede') });
    expect(await codes()).toEqual([]);
  });

  it('signed out, it sends to the log-in, which comes back here', async () => {
    const { user } = await sara({ signedIn: false });
    const { request } = attempt();
    expect(await redirectOf(() => connectDeviceAction(request, user.id))).toBe(loginPath(request));
    expect(await codes()).toEqual([]);
  });

  it('never connects another account than the one the page showed', async () => {
    const { user } = await sara();
    const other = await insertUser(db, { email: 'rami@example.com', name: 'Rami', clerkUserId: 'user_rami' });
    await insertMembership(db, (await insertCompany(db)).id, other.id);
    clerk.addUser({ id: 'user_rami', email: 'rami@example.com' });
    const { request } = attempt();
    // the page showed Sara; in another tab the browser signed in as Rami since
    clerk.signIn('user_rami');
    expect(await redirectOf(() => connectDeviceAction(request, user.id))).toBe(connectPath(request));
    expect(await codes()).toEqual([]);
    // shown again with Rami's name, it is his click
    await connect(request, other.id);
    expect(await codes()).toMatchObject([{ userId: other.id }]);
  });

  it('says so when the code can’t be made, and logs why without the request', async () => {
    const { user } = await sara();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { request } = attempt();
    await db.execute(sql`alter table device_codes add constraint closed check (false)`);
    expect(await connectDeviceAction(request, user.id)).toEqual({ error: t('fr', 'auth.generic') });
    const lines = inspect(logged.mock.calls, { depth: null });
    expect(lines).toContain('closed');
    for (const value of [request.challenge, request.state, request.device, user.id]) expect(lines).not.toContain(value);
  });
});

describe('logoutToConnectAction', () => {
  it('ends the session and comes back to this page, or to the log-in for any other address', async () => {
    const { account } = await sara();
    const path = connectPath(attempt().request);
    expect(await redirectOf(() => logoutToConnectAction(path))).toBe(path);
    expect(await clerk.currentUserId()).toBeNull();
    for (const bad of ['//evil.example', 'https://evil.example', '/admin', '/connect?port=1']) {
      clerk.signIn(account.id);
      expect(await redirectOf(() => logoutToConnectAction(bad))).toBe('/login');
    }
  });
});

describe('/connect', () => {
  const page = (query: Record<string, string | string[] | undefined>) => ConnectPage({ searchParams: Promise.resolve(query) });
  const markup = async (query: Record<string, string | string[] | undefined>) => renderToStaticMarkup(await page(query));

  it('shows the computer, the account and the warning, and connects nothing by itself', async () => {
    await sara();
    const { request } = attempt({ device: 'PC <b>de</b> Sara' });
    const html = await markup({ ...request });
    for (const text of [t('fr', 'auth.connect.title'), 'PC &lt;b&gt;de&lt;/b&gt; Sara', 'Sara Mansour', 'sara@example.com', t('fr', 'auth.connect.submit'), t('fr', 'common.cancel'), t('fr', 'auth.finish.notYours')]) {
      expect(html).toContain(text);
    }
    expect(html).toContain(t('fr', 'auth.connect.warn').replaceAll("'", '&#x27;'));
    expect(html).not.toContain('127.0.0.1');
    expect(await codes()).toEqual([]);
  });

  it('a link out of its form shows "Lien non valide", signed in or not, and asks nobody to log in', async () => {
    const { request } = attempt();
    const bad = [{}, { ...request, port: '80' }, { ...request, state: [request.state, request.state] }, { ...request, platform: undefined }];
    for (const query of bad) expect(await markup(query)).toContain(t('fr', 'auth.connect.invalidTitle'));
    await sara();
    for (const query of bad) {
      const html = await markup(query);
      expect(html).toContain(t('fr', 'auth.connect.invalidTitle'));
      expect(html).not.toContain('<button');
    }
  });

  it('signed out, it goes to the log-in, which comes back to it', async () => {
    const { request } = attempt();
    const to = await redirectOf(() => page({ ...request, next: 'https://evil.example' }));
    expect(to).toBe(loginPath(request));
    expect(to).not.toContain('evil');
  });

  it('an account that can’t track goes to its own place, from the page and from the action', async () => {
    const { request } = attempt();
    const { user, membership, company } = await sara();
    clerk.addUser({ id: 'user_new', email: 'new@example.com' });
    clerk.addUser({ id: 'user_seller', email: 'seller@example.com' });
    await insertUser(db, { email: 'seller@example.com', clerkUserId: 'user_seller', isSuperAdmin: true });
    const both = async () => {
      const to = await redirectOf(() => page({ ...request }));
      expect(await redirectOf(() => connectDeviceAction(request, user.id))).toBe(to);
      return to;
    };

    await db.update(companies).set({ status: 'suspended' }).where(eq(companies.id, company.id));
    expect(await both()).toBe('/suspended');
    await db.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.id, membership.id));
    expect(await both()).toBe('/login');
    clerk.signIn('user_new');
    expect(await both()).toBe('/finish');
    clerk.signIn('user_seller');
    expect(await both()).toBe('/admin');
    expect(await codes()).toEqual([]);
  });

  it('no other site can frame it', async () => {
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    const url = `http://127.0.0.1:3210${connectPath(attempt().request)}`;
    const res = (await proxy(new NextRequest(url, { headers: { host: '127.0.0.1:3210' } }), {} as NextFetchEvent))!;
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const rules = await nextConfig.headers!();
    expect(rules.find((r) => r.source === '/connect')?.headers).toEqual([{ key: 'X-Frame-Options', value: 'DENY' }]);
  });
});

describe('/connect/done', () => {
  const done = async (query: Record<string, string>) => renderToStaticMarkup(await DonePage({ searchParams: Promise.resolve(query) }));

  it('says it is connected, or that nothing was, to anyone', async () => {
    expect(await done({})).toContain(t('fr', 'auth.connect.doneTitle').replaceAll("'", '&#x27;'));
    for (const query of [{ cancelled: '' }, { cancelled: '1' }]) {
      const html = await done(query);
      expect(html).toContain(t('fr', 'auth.connect.cancelledTitle').replaceAll("'", '&#x27;'));
      expect(html).not.toContain(t('fr', 'auth.connect.doneTitle').replaceAll("'", '&#x27;'));
    }
  });
});

describe('the log-in with next', () => {
  const login = (query: { next?: string | string[] }) => LoginPage({ searchParams: Promise.resolve(query) });

  it('says why, for a sign-in the app asked for', async () => {
    const { request } = attempt();
    const html = renderToStaticMarkup(await login({ next: connectPath(request) }));
    expect(html).toContain(t('fr', 'auth.connect.loginLede'));
    expect(html).not.toContain(t('fr', 'auth.login.lede').replaceAll("'", '&#x27;'));
    for (const next of ['https://evil.example', '//evil.example', '/today']) {
      const plain = renderToStaticMarkup(await login({ next }));
      expect(plain).not.toContain(t('fr', 'auth.connect.loginLede'));
      expect(plain).not.toContain('evil');
    }
  });

  it('already signed in, it goes straight on, and only there', async () => {
    await sara();
    const path = connectPath(attempt().request);
    expect(await redirectOf(() => login({ next: path }))).toBe(path);
    for (const next of ['https://evil.example', '//evil.example', '/\\evil.example', '/admin', [path, path]]) {
      expect(await redirectOf(() => login({ next }))).toBe('/today');
    }
  });

  it('a deactivated member is told so there, with no way round to the page', async () => {
    await sara({ status: 'deactivated' });
    const html = renderToStaticMarkup(await login({ next: connectPath(attempt().request) }));
    expect(html).toContain(t('fr', 'auth.deactivated').split("'")[0]!);
  });
});
