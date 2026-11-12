/**
 * Fake mode's sign-in flows (Plan 3C Task 3): the dev route `POST /api/dev/fake-clerk` that plays
 * Clerk's Frontend API for the screens when there are no keys, and the flows behind it. The route
 * must refuse everything outside development with QUART_FAKE_CLERK=1 on a loopback host.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/dev/fake-clerk/route';
import { createFakeClerk, decodeFakeSession, fakeClerkIdFor, type FakeClerk } from '@/server/auth/clerk-fake';
import {
  createFakeFlows,
  FAKE_BACKUP_CODES,
  FAKE_DEFAULT_PASSWORD,
  FAKE_TOTP_CODE,
  type FakeFlowDeps,
  type FakeFlows,
} from '@/server/auth/fake-flows';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { DEMO_PASSWORD } from '../scripts/demo';
import { createTestDb } from './helpers/db';
import { insertUser } from './helpers/factories';

const T0 = new Date('2026-11-12T13:32:00Z');

describe('the fake flows', () => {
  let now: Date;
  let fake: FakeClerk;
  let flows: FakeFlows;
  let sent: Array<{ to: string; code: string; purpose: string }>;
  let quart: Map<string, { clerkUserId: string | null }>;
  let totp: string[];

  beforeEach(() => {
    now = T0;
    fake = createFakeClerk({ now: () => now });
    sent = [];
    quart = new Map();
    totp = [];
    const deps: FakeFlowDeps = {
      fake,
      now: () => now,
      quartUser: async (email) => quart.get(email) ?? null,
      sendCode: async (to, code, purpose) => void sent.push({ to, code, purpose }),
      totpEmails: () => totp,
    };
    flows = createFakeFlows(deps);
  });

  const run = (op: string, body: object = {}, client = 'c1', session: string | null = null) =>
    flows.handle(client, { op, ...body }, session);
  const lastCode = () => sent.at(-1)!.code;

  it('signs up: email, password and the draft; the emailed code; then a session for a verified user', async () => {
    const meta = { companyName: 'Tabarka Design', ownerName: 'Lina Trabelsi', timezone: 'Africa/Tunis', locale: 'fr' };
    expect((await run('signUp.start', { emailAddress: ' Lina@Tabarka-Design.tn', password: 'short', unsafeMetadata: meta })).body).toEqual({
      ok: false,
      error: { code: 'form_password_length_too_short' },
    });
    expect((await run('signUp.start', { emailAddress: 'lina@', password: 'long-enough-1' })).body).toMatchObject({
      error: { code: 'form_param_format_invalid' },
    });
    expect((await run('signUp.start', { emailAddress: 'lina@tabarka-design.tn', password: 'password1234' })).body).toMatchObject({
      error: { code: 'form_password_pwned' },
    });
    expect((await run('signUp.start', { emailAddress: ' Lina@Tabarka-Design.tn', password: 'long-enough-1', unsafeMetadata: meta })).body).toEqual({
      ok: true,
      status: 'code_sent',
    });
    expect(sent).toEqual([{ to: 'lina@tabarka-design.tn', code: expect.stringMatching(/^\d{6}$/), purpose: 'sign_up' }]);
    expect((await run('state')).body).toEqual({
      signUp: { emailAddress: 'lina@tabarka-design.tn', unsafeMetadata: meta },
      signIn: null,
    });

    const wrong = lastCode() === '000000' ? '111111' : '000000';
    expect((await run('signUp.verify', { code: wrong })).body).toMatchObject({ error: { code: 'form_code_incorrect' } });
    const reply = await run('signUp.verify', { code: lastCode() });
    expect(reply.body).toEqual({ ok: true, status: 'signed_in' });
    expect(reply.session?.userId).toBe(fakeClerkIdFor('lina@tabarka-design.tn'));
    // the user Clerk would now have: verified address, the draft kept for "Terminer…"
    expect(await fake.getUser(reply.session!.userId)).toMatchObject({
      primaryEmail: 'lina@tabarka-design.tn',
      emailVerified: true,
      unsafeMetadata: meta,
    });
    expect((await run('state')).body).toEqual({ signUp: null, signIn: null });
  });

  it('a resent code cancels the old one; a code expires after 10 minutes; five wrong tries end it', async () => {
    await run('signUp.start', { emailAddress: 'lina@tabarka-design.tn', password: 'long-enough-1' });
    const first = lastCode();
    await run('signUp.resend');
    const second = lastCode();
    if (first !== second) {
      expect((await run('signUp.verify', { code: first })).body).toMatchObject({ error: { code: 'form_code_incorrect' } });
    }
    now = new Date(T0.getTime() + 10 * 60_000 + 1);
    expect((await run('signUp.verify', { code: second })).body).toMatchObject({ error: { code: 'verification_expired' } });
    await run('signUp.resend');
    const third = lastCode();
    const wrong = third === '000000' ? '111111' : '000000';
    const codes = [];
    for (let i = 0; i < 5; i++) codes.push(((await run('signUp.verify', { code: wrong })).body as { error: { code: string } }).error.code);
    expect(codes).toEqual(['form_code_incorrect', 'form_code_incorrect', 'form_code_incorrect', 'form_code_incorrect', 'verification_failed']);
    expect((await run('signUp.verify', { code: third })).body).toMatchObject({ error: { code: 'verification_failed' } });
  });

  it('a Quart user (the seeds) is an account with the demo password; an address in use cannot sign up again', async () => {
    expect(FAKE_DEFAULT_PASSWORD).toBe(DEMO_PASSWORD);
    quart.set('owner@demo.quart', { clerkUserId: null });
    expect((await run('signUp.start', { emailAddress: 'owner@demo.quart', password: 'long-enough-1' })).body).toMatchObject({
      error: { code: 'form_identifier_exists' },
    });
    expect((await run('signIn.password', { emailAddress: 'nobody@demo.quart', password: DEMO_PASSWORD })).body).toMatchObject({
      error: { code: 'form_identifier_not_found' },
    });
    expect((await run('signIn.password', { emailAddress: 'owner@demo.quart', password: 'nope' })).body).toMatchObject({
      error: { code: 'form_password_incorrect' },
    });
    const ok = await run('signIn.password', { emailAddress: 'Owner@demo.quart', password: DEMO_PASSWORD });
    expect(ok.body).toEqual({ ok: true, status: 'signed_in' });
    expect(ok.session).toMatchObject({ userId: fakeClerkIdFor('owner@demo.quart'), secondFactorAt: null });
    // a user already linked signs in as its own Clerk id
    quart.set('sara@demo.quart', { clerkUserId: 'user_sara' });
    expect((await run('signIn.password', { emailAddress: 'sara@demo.quart', password: DEMO_PASSWORD })).session?.userId).toBe('user_sara');
  });

  it('sign-in with a second factor shows the code step; a backup code works', async () => {
    quart.set('camille@carthagestudio.tn', { clerkUserId: null });
    totp = ['camille@carthagestudio.tn'];
    const first = await run('signIn.password', { emailAddress: 'camille@carthagestudio.tn', password: DEMO_PASSWORD });
    expect(first.body).toEqual({ ok: true, status: 'needs_second_factor' });
    expect(first.session).toBeUndefined();
    expect((await run('state')).body).toMatchObject({ signIn: { status: 'needs_second_factor', identifier: 'camille@carthagestudio.tn' } });
    expect((await run('signIn.secondFactor', { strategy: 'totp', code: '000000' })).body).toMatchObject({ error: { code: 'form_code_incorrect' } });
    // Clerk's format, typed with a space or a dash
    const code = FAKE_BACKUP_CODES[0];
    const done = await run('signIn.secondFactor', { strategy: 'backup_code', code: `${code.slice(0, 4)}-${code.slice(4).toUpperCase()}` });
    expect(done.body).toEqual({ ok: true, status: 'signed_in' });
    expect(done.session?.secondFactorAt).toEqual(T0);
    // each backup code works once
    await run('signIn.password', { emailAddress: 'camille@carthagestudio.tn', password: DEMO_PASSWORD });
    expect((await run('signIn.secondFactor', { strategy: 'backup_code', code })).body).toMatchObject({ error: { code: 'form_code_incorrect' } });
    expect((await run('signIn.secondFactor', { strategy: 'totp', code: FAKE_TOTP_CODE })).body).toEqual({ ok: true, status: 'signed_in' });
  });

  it('too many wrong passwords lock the account until a time it gives', async () => {
    quart.set('sami@medinadigital.tn', { clerkUserId: null });
    let last: unknown;
    for (let i = 0; i < 5; i++) last = (await run('signIn.password', { emailAddress: 'sami@medinadigital.tn', password: 'wrong' })).body;
    expect(last).toEqual({ ok: false, error: { code: 'user_locked', lockedUntil: T0.getTime() + 3_600_000 } });
    expect((await run('signIn.password', { emailAddress: 'sami@medinadigital.tn', password: DEMO_PASSWORD })).body).toMatchObject({
      error: { code: 'user_locked' },
    });
  });

  it('forgot → code → new password signs in, and ends the other web sessions', async () => {
    quart.set('sami@medinadigital.tn', { clerkUserId: null });
    expect((await run('reset.start', { emailAddress: 'sami@medina-digital.tn' })).body).toMatchObject({
      error: { code: 'form_identifier_not_found' },
    });
    // an older session elsewhere, and the one making the reset
    const elsewhere = (await run('signIn.password', { emailAddress: 'sami@medinadigital.tn', password: DEMO_PASSWORD }, 'other')).session!;
    expect((await run('reset.start', { emailAddress: 'sami@medinadigital.tn' })).body).toEqual({ ok: true, status: 'code_sent' });
    expect(sent.at(-1)).toMatchObject({ to: 'sami@medinadigital.tn', purpose: 'reset_password' });
    expect((await run('state')).body).toMatchObject({
      signIn: { status: 'needs_first_factor', firstFactor: 'reset_password_email_code', identifier: 'sami@medinadigital.tn' },
    });
    expect((await run('reset.password', { password: 'a-new-password-1' })).body).toMatchObject({ error: { code: 'sign_in_missing' } });
    expect((await run('reset.verify', { code: lastCode() })).body).toEqual({ ok: true, status: 'needs_new_password' });
    expect((await run('reset.password', { password: 'password1234' })).body).toMatchObject({ error: { code: 'form_password_pwned' } });
    const done = await run('reset.password', { password: 'a-new-password-1', signOutOfOtherSessions: true });
    expect(done.body).toEqual({ ok: true, status: 'signed_in' });
    expect(fake.isEnded(elsewhere.sessionId)).toBe(true);
    expect(fake.isEnded(done.session!.sessionId)).toBe(false);
    // the new password is the one now
    expect((await run('signIn.password', { emailAddress: 'sami@medinadigital.tn', password: DEMO_PASSWORD })).body).toMatchObject({
      error: { code: 'form_password_incorrect' },
    });
    expect((await run('signIn.password', { emailAddress: 'sami@medinadigital.tn', password: 'a-new-password-1' })).body).toEqual({
      ok: true,
      status: 'signed_in',
    });
  });

  it('signing out ends the session', async () => {
    const reply = await run('signOut', {}, 'c1', 'sess_x');
    expect(reply).toMatchObject({ signOut: true });
    expect(fake.isEnded('sess_x')).toBe(true);
  });
});

/* ---------- the dev route ---------- */

describe('POST /api/dev/fake-clerk', () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
    setDbForTests(db);
    globalThis.__quartFakeFlows = undefined;
    globalThis.__quartFakeClerk = undefined;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    resetDbForTests();
    await closeDb(db);
  });

  const post = (body: object, host = '127.0.0.1:3200', cookie = '') =>
    POST(
      new NextRequest(`http://${host}/api/dev/fake-clerk`, {
        method: 'POST',
        headers: { host, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );

  it('refuses everything outside development with QUART_FAKE_CLERK=1 on a loopback host', async () => {
    const refusedWith = async () => (await post({ op: 'state' })).status;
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
    expect((await post({ op: 'state' }, '192.168.56.1:3200')).status).toBe(404);
    expect((await post({ op: 'state' }, 'localhost.evil.example')).status).toBe(404);
    // and only then
    expect((await post({ op: 'state' })).status).toBe(200);
  });

  it('drives a whole sign-up: the code goes to the dev outbox, the session to the fake-mode cookie', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    const start = await post({
      op: 'signUp.start',
      emailAddress: 'lina@tabarka-design.tn',
      password: 'long-enough-1',
      unsafeMetadata: { companyName: 'Tabarka Design' },
    });
    expect(await start.json()).toEqual({ ok: true, status: 'code_sent' });
    const client = start.cookies.get('quart_fake_client')!;
    expect(client.httpOnly).toBe(true);
    const cookie = `quart_fake_client=${client.value}`;

    const outbox = process.env.MAIL_OUTBOX_DIR!;
    const mail = readdirSync(outbox)
      .map((f) => JSON.parse(readFileSync(join(outbox, f), 'utf8')) as { to: string; text: string })
      .find((m) => m.to === 'lina@tabarka-design.tn')!;
    const code = /\b(\d{6})\b/.exec(mail.text)![1]!;

    const verified = await post({ op: 'signUp.verify', code }, '127.0.0.1:3200', cookie);
    expect(await verified.json()).toEqual({ ok: true, status: 'signed_in' });
    const session = decodeFakeSession(verified.cookies.get('quart_fake_clerk')?.value);
    expect(session?.userId).toBe(fakeClerkIdFor('lina@tabarka-design.tn'));

    const out = await post({ op: 'signOut' }, '127.0.0.1:3200', `${cookie}; quart_fake_clerk=${verified.cookies.get('quart_fake_clerk')!.value}`);
    expect(out.headers.get('set-cookie')).toMatch(/quart_fake_clerk=;/);
    expect(globalThis.__quartFakeClerk!.isEnded(session!.sessionId)).toBe(true);
  });

  it('knows the Quart users as accounts (the seeds), with the demo password', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('QUART_FAKE_CLERK', '1');
    await insertUser(db, { email: 'owner@demo.quart' });
    const res = await post({ op: 'signIn.password', emailAddress: 'owner@demo.quart', password: DEMO_PASSWORD });
    expect(await res.json()).toEqual({ ok: true, status: 'signed_in' });
    expect(decodeFakeSession(res.cookies.get('quart_fake_clerk')?.value)?.userId).toBe(fakeClerkIdFor('owner@demo.quart'));
  });
});
