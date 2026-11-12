/**
 * Super-admin accounts and their sign-in (spec §5.1 and §5.3a): a password step that opens a
 * 10-minute challenge, then a TOTP code (set up on the first sign-in) or a one-time recovery code,
 * then a 12-hour `admin` session that never slides. Five failed checks for one address in 15
 * minutes lock it, and the lock is checked before the password. Admin and customer sessions never
 * open each other's doors.
 */
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Secret, TOTP } from 'otpauth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The real argon2 functions, watched, so a test can tell whether a password was checked at all.
vi.mock('@/server/auth/password', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/server/auth/password')>();
  return { ...real, verifyPassword: vi.fn(real.verifyPassword) };
});

import { GET as meGET } from '@/app/api/v1/me/route';
import { createSuperAdmin } from '@/server/admin/accounts';
import {
  ADMIN_LOCK_WINDOW_MS,
  adminChallengeFromToken,
  adminFromToken,
  adminPasswordStep,
  adminSetupConfirm,
  adminSetupStart,
  adminVerify,
} from '@/server/admin/auth';
import { RECOVERY_ALPHABET, hashRecoveryCode, normalizeRecoveryCode } from '@/server/admin/recovery';
import { decryptSecret, encryptSecret } from '@/server/admin/totp';
import { loginFlow } from '@/server/auth-flows';
import { verifyPassword } from '@/server/auth/password';
import { ADMIN_CHALLENGE_MS, SESSION_LIFETIME_MS, createSession } from '@/server/auth/sessions';
import { viewerFromToken } from '@/server/auth/viewer';
import { signUpCompany } from '@/server/companies';
import { closeDb, resetDbForTests, setDbForTests, type Db } from '@/server/db/client';
import { SESSION_KINDS, adminRecoveryCodes, auditLog, memberships, sessions, users } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { deviceLogin } from '@/server/tracking';
import { createTestDb } from './helpers/db';
import { insertCompany, insertMembership } from './helpers/factories';
import { recordingDb } from './helpers/recording-db';

const T0 = new Date('2026-11-12T13:32:00Z');
const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const at = (ms: number) => new Date(T0.getTime() + ms);

const EMAIL = 'yassine@quart.app';
const PASSWORD = 'seller-password-1';

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
});
afterEach(async () => {
  vi.mocked(verifyPassword).mockClear();
  vi.unstubAllEnvs();
  await closeDb(db);
});

const seller = async (email = EMAIL) =>
  (await createSuperAdmin(db, { email, name: 'Yassine Amri', password: PASSWORD })).userId;

/** The 6-digit code an authenticator shows for `secret` at `when`. */
const codeAt = (secret: string, when: Date) =>
  TOTP.generate({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30, timestamp: when.getTime() });

async function passwordOk(now: Date, email = EMAIL) {
  const res = await adminPasswordStep(db, { email, password: PASSWORD, now });
  if (!res.ok) throw new Error(`password step failed: ${res.reason}`);
  return res;
}

/** A seller who finished setting up two-step sign-in at `now`. */
async function enrolled(now = T0) {
  const userId = await seller();
  const { token } = await passwordOk(now);
  const { secret } = await adminSetupStart(db, token, now);
  const done = await adminSetupConfirm(db, token, codeAt(secret, now), now);
  if (!done.ok) throw new Error('setup failed');
  return { userId, secret, token: done.token, recoveryCodes: done.recoveryCodes };
}

const auditRows = (action: string) =>
  db.select().from(auditLog).where(eq(auditLog.action, action)).orderBy(auditLog.createdAt);

/* ---------- accounts ---------- */

describe('super-admin accounts', () => {
  it('createSuperAdmin makes a super-admin with no membership; a taken email is refused', async () => {
    const { userId } = await createSuperAdmin(db, { email: ' Yassine@Quart.app ', name: 'Yassine Amri', password: PASSWORD });
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    expect(user).toMatchObject({ email: EMAIL, name: 'Yassine Amri', isSuperAdmin: true, totpSecretEnc: null, totpEnabledAt: null });
    expect(user!.passwordHash.startsWith('$argon2id$')).toBe(true);
    expect(await db.select().from(memberships).where(eq(memberships.userId, userId))).toEqual([]);
    // the account's creation is on the record (no password in it)
    const [created] = await auditRows('admin.account_created');
    expect(created).toMatchObject({ actorUserId: null, companyId: null, targetId: userId, meta: { email: EMAIL } });

    // taken in any role: another seller, or a customer
    await expect(createSuperAdmin(db, { email: 'YASSINE@quart.app', name: 'X', password: PASSWORD })).rejects.toMatchObject({
      code: 'email_taken',
      status: 409,
    });
    await signUpCompany(db, {
      companyName: 'Medina Digital', ownerName: 'Sami Ferchichi', email: 'sami@medinadigital.tn',
      password: 'owner-password-1', locale: 'fr', timezone: 'Africa/Tunis', now: T0,
    });
    await expect(createSuperAdmin(db, { email: 'sami@medinadigital.tn', name: 'X', password: PASSWORD })).rejects.toMatchObject({
      code: 'email_taken',
    });
    // the password rule is the customer one
    await expect(createSuperAdmin(db, { email: 'sonia@quart.app', name: 'Sonia', password: 'short' })).rejects.toBeInstanceOf(AppError);
    await expect(createSuperAdmin(db, { email: 'not-an-email', name: 'Sonia', password: PASSWORD })).rejects.toMatchObject({ code: 'validation' });
    await expect(createSuperAdmin(db, { email: 'sonia@quart.app', name: ' ', password: PASSWORD })).rejects.toMatchObject({ code: 'validation' });
  });
});

/* ---------- the password step ---------- */

describe('password step', () => {
  it('wrong password is invalid and audited with null company', async () => {
    const userId = await seller();
    expect(await adminPasswordStep(db, { email: EMAIL, password: 'wrong-password-1', now: T0 })).toEqual({ ok: false, reason: 'invalid' });
    const [row] = await auditRows('admin.signin_failed');
    expect(row).toMatchObject({ companyId: null, actorUserId: userId, meta: { email: EMAIL, reason: 'invalid' } });
    expect(row!.createdAt).toEqual(T0);
    // what was typed is never recorded
    expect(JSON.stringify(row)).not.toContain('wrong-password-1');
    expect(await db.select().from(sessions)).toEqual([]);
  });

  it('password step: unknown email is audited with null actor', async () => {
    await seller();
    expect(await adminPasswordStep(db, { email: 'Nobody@Quart.app', password: PASSWORD, now: T0 })).toEqual({ ok: false, reason: 'invalid' });
    const [row] = await auditRows('admin.signin_failed');
    expect(row).toMatchObject({ companyId: null, actorUserId: null, meta: { email: 'nobody@quart.app', reason: 'invalid' } });
    // an unknown address still costs one password check, like a known one
    expect(verifyPassword).toHaveBeenCalledTimes(1);
    expect(await db.select().from(sessions)).toEqual([]);
  });

  it("a customer owner's correct password at /admin is invalid", async () => {
    await signUpCompany(db, {
      companyName: 'Medina Digital', ownerName: 'Sami Ferchichi', email: 'sami@medinadigital.tn',
      password: 'owner-password-1', locale: 'fr', timezone: 'Africa/Tunis', now: T0,
    });
    expect(await adminPasswordStep(db, { email: 'sami@medinadigital.tn', password: 'owner-password-1', now: T0 })).toEqual({
      ok: false,
      reason: 'invalid',
    });
    // the customer is not a seller: the row names no actor, so the seller's journal shows the address only
    const [row] = await auditRows('admin.signin_failed');
    expect(row).toMatchObject({ actorUserId: null, companyId: null, meta: { email: 'sami@medinadigital.tn', reason: 'invalid' } });
    expect(await db.select().from(sessions)).toEqual([]);
  });

  it('a super-admin given a membership by mistake is refused too', async () => {
    const userId = await seller();
    const company = await insertCompany(db);
    await insertMembership(db, company.id, userId, 'owner');
    expect(await adminPasswordStep(db, { email: EMAIL, password: PASSWORD, now: T0 })).toEqual({ ok: false, reason: 'invalid' });
  });

  it('five failures in 15 minutes lock the email; the sixth is locked even with the right password; after 15 minutes it works', async () => {
    const userId = await seller();
    for (let i = 0; i < 5; i++) {
      expect(await adminPasswordStep(db, { email: EMAIL, password: `wrong-${i}-password`, now: at(i * MIN) })).toEqual({
        ok: false,
        reason: 'invalid',
      });
    }
    expect(verifyPassword).toHaveBeenCalledTimes(5);

    // the sixth: refused without a password check, until the oldest of the five leaves the window
    const sixth = await adminPasswordStep(db, { email: EMAIL, password: PASSWORD, now: at(5 * MIN) });
    expect(sixth).toEqual({ ok: false, reason: 'locked', until: at(15 * MIN) });
    expect(verifyPassword).toHaveBeenCalledTimes(5);
    const failed = await auditRows('admin.signin_failed');
    expect(failed.map((r) => (r.meta as { reason: string }).reason)).toEqual(['invalid', 'invalid', 'invalid', 'invalid', 'invalid', 'locked']);
    expect(failed[5]).toMatchObject({ actorUserId: userId, companyId: null, meta: { email: EMAIL, reason: 'locked' } });
    expect(await db.select().from(sessions)).toEqual([]);

    // retrying while locked doesn't move the time
    expect(await adminPasswordStep(db, { email: EMAIL, password: PASSWORD, now: at(14 * MIN) })).toEqual({
      ok: false,
      reason: 'locked',
      until: at(15 * MIN),
    });
    expect(await adminPasswordStep(db, { email: EMAIL, password: PASSWORD, now: at(15 * MIN - 1) })).toMatchObject({ reason: 'locked' });
    expect(verifyPassword).toHaveBeenCalledTimes(5);

    // the right password works once the oldest failure is 15 minutes old: 4 left in the window
    expect(await adminPasswordStep(db, { email: EMAIL, password: PASSWORD, now: at(15 * MIN) })).toMatchObject({ ok: true, next: 'setup' });
  });

  it('the lock is the same for an unknown address, so it tells nothing about who exists', async () => {
    for (let i = 0; i < 5; i++) await adminPasswordStep(db, { email: 'ghost@quart.app', password: 'x', now: at(i * SEC) });
    expect(await adminPasswordStep(db, { email: 'ghost@quart.app', password: 'x', now: at(10 * SEC) })).toEqual({
      ok: false,
      reason: 'locked',
      until: new Date(T0.getTime() + ADMIN_LOCK_WINDOW_MS),
    });
  });

  it('the lock is per address: another seller still signs in', async () => {
    await seller();
    await seller('sonia@quart.app');
    for (let i = 0; i < 5; i++) await adminPasswordStep(db, { email: EMAIL, password: 'nope-nope-1', now: at(i * SEC) });
    expect(await adminPasswordStep(db, { email: 'sonia@quart.app', password: PASSWORD, now: at(10 * SEC) })).toMatchObject({ ok: true });
  });

  it('serialises attempts per address: the lock comes before the count, the password check and the writes', async () => {
    const rec = await recordingDb({ params: true });
    try {
      await createSuperAdmin(rec.db, { email: EMAIL, name: 'Yassine Amri', password: PASSWORD });
      rec.log.length = 0;
      await adminPasswordStep(rec.db, { email: EMAIL, password: 'wrong-password-1', now: T0 });
      expect(rec.log[0]).toBe('BEGIN');
      expect(rec.log[1]).toMatch(/^select pg_advisory_xact_lock\(hashtext\(\$1\)\) -- \["admin-signin:yassine@quart\.app"\]$/);
      const count = rec.log.findIndex((q) => q.includes('"audit_log"') && q.startsWith('select'));
      const insert = rec.log.findIndex((q) => q.startsWith('insert into "audit_log"'));
      expect(count).toBeGreaterThan(1);
      expect(insert).toBeGreaterThan(count);
      expect(rec.log.at(-1)).toBe('COMMIT');
    } finally {
      await rec.close();
    }
  });
});

/* ---------- two-step sign-in ---------- */

describe('two-step sign-in', () => {
  it('first login goes to setup; confirming a valid TOTP issues 10 unique recovery codes and verifies the session', async () => {
    const userId = await seller();
    const step = await passwordOk(T0);
    expect(step).toMatchObject({ next: 'setup', expiresAt: at(ADMIN_CHALLENGE_MS) });
    expect(ADMIN_CHALLENGE_MS).toBe(10 * MIN);
    const [ok] = await auditRows('admin.signin_password_ok');
    expect(ok).toMatchObject({ actorUserId: userId, companyId: null });

    // the challenge is not a session yet
    expect(await adminFromToken(db, step.token, T0)).toBeNull();
    expect(await adminChallengeFromToken(db, step.token, T0)).toMatchObject({ email: EMAIL, next: 'setup', expiresAt: at(10 * MIN) });

    const { secret, otpauthUrl } = await adminSetupStart(db, step.token, T0);
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    const url = new URL(otpauthUrl);
    expect(url.protocol).toBe('otpauth:');
    expect(url.searchParams.get('secret')).toBe(secret);
    expect(url.searchParams.get('issuer')).toBe('Quart vendeur');
    expect(url.searchParams.get('algorithm')).toBe('SHA1');
    expect(url.searchParams.get('digits')).toBe('6');
    expect(url.searchParams.get('period')).toBe('30');
    expect(decodeURIComponent(url.pathname)).toContain(EMAIL);
    // shown again on a reload of the same challenge, so a scanned code stays good
    expect((await adminSetupStart(db, step.token, at(MIN))).secret).toBe(secret);

    // a wrong code does nothing
    const wrong = String((Number(codeAt(secret, T0)) + 1) % 1_000_000).padStart(6, '0');
    expect(await adminSetupConfirm(db, step.token, wrong, T0)).toEqual({ ok: false });
    expect((await db.select().from(users).where(eq(users.id, userId)))[0]!.totpEnabledAt).toBeNull();

    const done = await adminSetupConfirm(db, step.token, codeAt(secret, at(MIN)), at(MIN));
    if (!done.ok) throw new Error('expected setup to succeed');
    expect(done.recoveryCodes).toHaveLength(10);
    expect(new Set(done.recoveryCodes).size).toBe(10);
    const one = `[${RECOVERY_ALPHABET}]{4}`;
    for (const code of done.recoveryCodes) expect(code).toMatch(new RegExp(`^${one}-${one}$`));
    // stored as hashes only
    const stored = await db.select().from(adminRecoveryCodes).where(eq(adminRecoveryCodes.userId, userId));
    expect(stored.map((r) => r.codeHash).sort()).toEqual(done.recoveryCodes.map((c) => hashRecoveryCode(c)).sort());
    expect(JSON.stringify(stored)).not.toMatch(new RegExp(done.recoveryCodes.join('|')));

    // the session: a fresh token (the challenge's is gone), 12 hours from now
    expect(done.token).not.toBe(step.token);
    expect(done.expiresAt).toEqual(at(MIN + 12 * HOUR));
    expect(SESSION_LIFETIME_MS.admin).toBe(12 * HOUR);
    expect(await adminFromToken(db, done.token, at(MIN))).toEqual({
      userId,
      name: 'Yassine Amri',
      email: EMAIL,
      expiresAt: at(MIN + 12 * HOUR),
    });
    expect(await adminFromToken(db, step.token, at(MIN))).toBeNull();
    expect(await adminChallengeFromToken(db, step.token, at(MIN))).toBeNull();
    const [row] = await db.select().from(sessions).where(eq(sessions.userId, userId));
    expect(row).toMatchObject({ kind: 'admin', mfaVerifiedAt: at(MIN) });

    expect(await auditRows('admin.totp_enabled')).toMatchObject([{ actorUserId: userId, companyId: null }]);
    expect(await auditRows('admin.signin')).toMatchObject([{ actorUserId: userId, companyId: null, meta: { method: 'totp' } }]);

    // the next sign-in asks for a code
    expect(await passwordOk(at(2 * MIN))).toMatchObject({ next: 'verify' });
    // and setup can't be started again over an enabled one
    const again = await passwordOk(at(3 * MIN));
    await expect(adminSetupStart(db, again.token, at(3 * MIN))).rejects.toMatchObject({ code: 'unauthorized' });
    expect(await adminSetupConfirm(db, again.token, codeAt(secret, at(3 * MIN)), at(3 * MIN))).toEqual({ ok: false });
  });

  it('a new challenge before setup is finished gets a new secret', async () => {
    await seller();
    const first = await passwordOk(T0);
    const a = await adminSetupStart(db, first.token, T0);
    const second = await passwordOk(at(MIN));
    const b = await adminSetupStart(db, second.token, at(MIN));
    expect(b.secret).not.toBe(a.secret);
    // the first challenge's code no longer enables anything
    expect(await adminSetupConfirm(db, first.token, codeAt(a.secret, at(MIN)), at(MIN))).toEqual({ ok: false });
  });

  it('verify with the authenticator signs in and is audited', async () => {
    const { userId, secret } = await enrolled();
    const step = await passwordOk(at(5 * MIN));
    expect(step.next).toBe('verify');
    const res = await adminVerify(db, step.token, { code: codeAt(secret, at(5 * MIN)) }, at(5 * MIN));
    if (!res.ok) throw new Error('expected verify to succeed');
    expect(res.token).not.toBe(step.token);
    expect(await adminFromToken(db, res.token, at(5 * MIN))).toMatchObject({ userId, email: EMAIL });
    expect(await adminFromToken(db, step.token, at(5 * MIN))).toBeNull();
    const signins = await auditRows('admin.signin');
    expect(signins.at(-1)).toMatchObject({ actorUserId: userId, companyId: null, meta: { method: 'totp' } });
    // spaces in the typed code are fine ("482 913")
    const next = await passwordOk(at(6 * MIN));
    const typed = codeAt(secret, at(6 * MIN));
    expect(await adminVerify(db, next.token, { code: `${typed.slice(0, 3)} ${typed.slice(3)}` }, at(6 * MIN))).toMatchObject({ ok: true });
  });

  it('a TOTP code cannot be reused (same step)', async () => {
    const { secret } = await enrolled(T0);
    // setup used the code of T0's step: the same code, a few seconds later, is refused
    const first = await passwordOk(at(10 * SEC));
    expect(await adminVerify(db, first.token, { code: codeAt(secret, T0) }, at(10 * SEC))).toEqual({ ok: false, reason: 'mfa' });

    // the next step's code works once ...
    const later = at(5 * MIN);
    const code = codeAt(secret, later);
    expect(await adminVerify(db, first.token, { code }, later)).toMatchObject({ ok: true });
    // ... and never again, even within its own 30 seconds
    const second = await passwordOk(at(5 * MIN + 5 * SEC));
    expect(await adminVerify(db, second.token, { code }, at(5 * MIN + 5 * SEC))).toEqual({ ok: false, reason: 'mfa' });
    // the window allows one step either way (clock drift): a code one step ahead works ...
    const third = await passwordOk(at(5 * MIN + 31 * SEC));
    expect(await adminVerify(db, third.token, { code: codeAt(secret, at(6 * MIN + SEC)) }, at(5 * MIN + 31 * SEC))).toMatchObject({ ok: true });
    // ... and after it, the current step's code is an older one, inside the window but refused
    const fourth = await passwordOk(at(5 * MIN + 40 * SEC));
    expect(await adminVerify(db, fourth.token, { code: codeAt(secret, at(5 * MIN + 40 * SEC)) }, at(5 * MIN + 40 * SEC))).toEqual({
      ok: false,
      reason: 'mfa',
    });
    // a failed code is audited as such
    const failed = await auditRows('admin.signin_failed');
    expect(failed.map((r) => r.meta)).toEqual([
      { email: EMAIL, reason: 'mfa' },
      { email: EMAIL, reason: 'mfa' },
      { email: EMAIL, reason: 'mfa' },
    ]);
  });

  it('a recovery code works once', async () => {
    const { userId, recoveryCodes } = await enrolled();
    const step = await passwordOk(at(MIN));
    // typed loosely: capitals, spaces, no hyphen
    const typed = ` ${recoveryCodes[3]!.toUpperCase().replace('-', '')} `;
    const res = await adminVerify(db, step.token, { recoveryCode: typed }, at(MIN));
    if (!res.ok) throw new Error('expected the recovery code to work');
    expect(await adminFromToken(db, res.token, at(MIN))).toMatchObject({ userId });
    const signin = (await auditRows('admin.signin')).at(-1);
    expect(signin).toMatchObject({ meta: { method: 'recovery', recoveryLeft: 9 } });
    const [used] = await db
      .select()
      .from(adminRecoveryCodes)
      .where(and(eq(adminRecoveryCodes.userId, userId), eq(adminRecoveryCodes.codeHash, hashRecoveryCode(recoveryCodes[3]!))));
    expect(used!.usedAt).toEqual(at(MIN));

    const again = await passwordOk(at(2 * MIN));
    expect(await adminVerify(db, again.token, { recoveryCode: recoveryCodes[3]! }, at(2 * MIN))).toEqual({ ok: false, reason: 'mfa' });
    expect((await auditRows('admin.signin_failed')).at(-1)).toMatchObject({ meta: { email: EMAIL, reason: 'mfa' } });
    // another one still works
    expect(await adminVerify(db, again.token, { recoveryCode: recoveryCodes[4]! }, at(2 * MIN))).toMatchObject({ ok: true });
    expect((await auditRows('admin.signin')).at(-1)).toMatchObject({ meta: { method: 'recovery', recoveryLeft: 8 } });
  });

  it("a recovery code opens only its own seller's account", async () => {
    const { recoveryCodes } = await enrolled();
    // Sonia, set up too
    await seller('sonia@quart.app');
    const s = await passwordOk(at(MIN), 'sonia@quart.app');
    const { secret } = await adminSetupStart(db, s.token, at(MIN));
    await adminSetupConfirm(db, s.token, codeAt(secret, at(MIN)), at(MIN));
    const step = await passwordOk(at(2 * MIN), 'sonia@quart.app');
    expect(await adminVerify(db, step.token, { recoveryCode: recoveryCodes[0]! }, at(2 * MIN))).toEqual({ ok: false, reason: 'mfa' });
  });

  it('recovery codes: one canonical form, nothing else accepted', () => {
    expect(RECOVERY_ALPHABET).toHaveLength(32);
    expect(new Set(RECOVERY_ALPHABET).size).toBe(32);
    // no look-alikes: 0/o, 1/l
    expect(RECOVERY_ALPHABET).not.toMatch(/[01lo]/);
    expect(normalizeRecoveryCode(' K7MP 3XQ9 ')).toBe('k7mp-3xq9');
    expect(normalizeRecoveryCode('k7mp-3xq9')).toBe('k7mp-3xq9');
    expect(normalizeRecoveryCode('k7mp-3xq')).toBeNull();
    expect(normalizeRecoveryCode('k7mp-3xq0')).toBeNull();
    expect(normalizeRecoveryCode('k7mp-3xq9-a')).toBeNull();
    expect(hashRecoveryCode('k7mp-3xq9')).toBe(createHash('sha256').update('k7mp-3xq9').digest('hex'));
  });

  it('failed codes count toward the same lock as passwords', async () => {
    const { secret } = await enrolled();
    const step = await passwordOk(at(MIN));
    for (let i = 0; i < 5; i++) {
      expect(await adminVerify(db, step.token, { code: '000000' }, at(MIN + i * SEC))).toEqual({ ok: false, reason: 'mfa' });
    }
    // the right code is now refused without being checked, and the challenge is closed
    const locked = await adminVerify(db, step.token, { code: codeAt(secret, at(2 * MIN)) }, at(2 * MIN));
    expect(locked).toEqual({ ok: false, reason: 'locked', until: at(MIN + ADMIN_LOCK_WINDOW_MS) });
    expect((await auditRows('admin.signin_failed')).at(-1)).toMatchObject({ meta: { email: EMAIL, reason: 'locked' } });
    expect(await adminChallengeFromToken(db, step.token, at(2 * MIN))).toBeNull();
    // and so is the password step
    expect(await adminPasswordStep(db, { email: EMAIL, password: PASSWORD, now: at(3 * MIN) })).toMatchObject({ reason: 'locked' });
  });

  it('a pending (unverified) session is not an admin', async () => {
    await seller();
    const step = await passwordOk(T0);
    expect(await adminFromToken(db, step.token, T0)).toBeNull();
    // it expires after 10 minutes: no setup, no verify
    expect(await adminChallengeFromToken(db, step.token, at(10 * MIN))).toBeNull();
    await expect(adminSetupStart(db, step.token, at(10 * MIN))).rejects.toMatchObject({ code: 'unauthorized' });
    const { secret } = await adminSetupStart(db, step.token, at(9 * MIN));
    expect(await adminSetupConfirm(db, step.token, codeAt(secret, at(10 * MIN)), at(10 * MIN))).toEqual({ ok: false });
    // nor is an unknown or empty token
    expect(await adminFromToken(db, 'not-a-token', T0)).toBeNull();
    expect(await adminFromToken(db, '', T0)).toBeNull();
    expect(await adminVerify(db, 'not-a-token', { code: '123456' }, T0)).toEqual({ ok: false, reason: 'expired' });
  });

  it('a seller with an authenticator is still no admin between the password and the code', async () => {
    await enrolled(T0);
    const step = await passwordOk(at(MIN));
    expect(step.next).toBe('verify');
    expect(await adminFromToken(db, step.token, at(MIN))).toBeNull();
    expect(await adminFromToken(db, step.token, at(2 * MIN))).toBeNull();
  });

  it('adminFromToken expires at 12 h and never slides', async () => {
    const { token } = await enrolled(T0);
    const [before] = await db.select().from(sessions).where(eq(sessions.kind, 'admin'));
    expect(await adminFromToken(db, token, at(12 * HOUR - 1))).not.toBeNull();
    expect(await adminFromToken(db, token, at(6 * HOUR))).not.toBeNull();
    const [after] = await db.select().from(sessions).where(eq(sessions.kind, 'admin'));
    expect(after!.expiresAt).toEqual(before!.expiresAt);
    expect(after!.lastSeenAt).toEqual(before!.lastSeenAt);
    expect(await adminFromToken(db, token, at(12 * HOUR))).toBeNull();
  });

  it('a seller who is no longer a super-admin, or who gained a membership, loses the session', async () => {
    const { userId, token } = await enrolled(T0);
    await db.update(users).set({ isSuperAdmin: false }).where(eq(users.id, userId));
    expect(await adminFromToken(db, token, at(MIN))).toBeNull();
    await db.update(users).set({ isSuperAdmin: true }).where(eq(users.id, userId));
    expect(await adminFromToken(db, token, at(MIN))).not.toBeNull();
    await insertMembership(db, (await insertCompany(db)).id, userId, 'owner');
    expect(await adminFromToken(db, token, at(MIN))).toBeNull();
  });
});

/* ---------- separation ---------- */

describe('separation of admin and customer sessions', () => {
  it('an admin session token never yields a customer viewer and a web token never yields an admin', async () => {
    expect(SESSION_KINDS).toEqual(['web', 'device', 'admin']);
    const { token: adminToken } = await enrolled(T0);
    for (const kind of [undefined, 'web', 'device', 'admin'] as const) {
      expect(await viewerFromToken(db, adminToken, at(MIN), kind ? { kind } : {})).toBeNull();
    }
    // even if the seller somehow had a membership, an admin session is never a customer one
    const company = await insertCompany(db);
    const sellerRow = (await db.select().from(users).where(eq(users.email, EMAIL)))[0]!;
    await insertMembership(db, company.id, sellerRow.id, 'owner');
    expect(await viewerFromToken(db, adminToken, at(MIN))).toBeNull();

    // a customer's web and device sessions are never an admin
    const { userId } = await signUpCompany(db, {
      companyName: 'Medina Digital', ownerName: 'Sami Ferchichi', email: 'sami@medinadigital.tn',
      password: 'owner-password-1', locale: 'fr', timezone: 'Africa/Tunis', now: T0,
    });
    const web = await createSession(db, userId, { kind: 'web', now: T0 });
    const device = await createSession(db, userId, { kind: 'device', now: T0 });
    expect(await adminFromToken(db, web.token, at(MIN))).toBeNull();
    expect(await adminFromToken(db, device.token, at(MIN))).toBeNull();
    expect(await adminChallengeFromToken(db, web.token, at(MIN))).toBeNull();
    expect(await adminVerify(db, web.token, { code: '123456' }, at(MIN))).toEqual({ ok: false, reason: 'expired' });
    await expect(adminSetupStart(db, web.token, at(MIN))).rejects.toMatchObject({ code: 'unauthorized' });
    // nor can the sign-in steps be used to end a customer's session
    expect(await db.select().from(sessions).where(eq(sessions.userId, userId))).toHaveLength(2);
  });

  it('the device API refuses an admin token', async () => {
    const { token } = await enrolled(new Date());
    setDbForTests(db);
    try {
      const res = await meGET(new Request('http://localhost/api/v1/me', { headers: { authorization: `Bearer ${token}` } }));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'unauthorized' });
    } finally {
      resetDbForTests();
    }
  });

  it('a super-admin at the customer /login gets no session', async () => {
    await enrolled(T0);
    const form = new FormData();
    form.set('email', EMAIL);
    form.set('password', PASSWORD);
    const before = await db.select().from(sessions);
    expect(await loginFlow(db, form, { locale: 'fr', now: at(MIN) })).toEqual({
      ok: false,
      field: 'password',
      error: 'E-mail ou mot de passe incorrect.',
    });
    // not even for a moment: no web session row was made
    expect(await db.select().from(sessions)).toEqual(before);
    // and the desktop app's sign-in says the same as a wrong password
    await expect(deviceLogin(db, { email: EMAIL, password: PASSWORD, deviceName: 'PC', platform: 'windows' }, at(MIN))).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
    });
    expect(await db.select().from(sessions)).toEqual(before);
  });
});

/* ---------- the stored secret ---------- */

describe('the TOTP secret', () => {
  it('the TOTP secret is stored encrypted', async () => {
    const userId = await seller();
    const step = await passwordOk(T0);
    const { secret } = await adminSetupStart(db, step.token, T0);
    const [row] = await db.select().from(users).where(eq(users.id, userId));
    const stored = row!.totpSecretEnc!;
    expect(stored).not.toContain(secret);
    expect(stored.toLowerCase()).not.toContain(secret.toLowerCase());
    // iv.tag.ciphertext, base64url: a 12-byte IV and a 16-byte GCM tag
    const [iv, tag, ct] = stored.split('.');
    expect(Buffer.from(iv!, 'base64url')).toHaveLength(12);
    expect(Buffer.from(tag!, 'base64url')).toHaveLength(16);
    expect(ct).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decryptSecret(stored, userId)).toBe(secret);
    // bound to its seller: copied onto another account, it doesn't decrypt
    expect(() => decryptSecret(stored, '00000000-0000-4000-8000-000000000000')).toThrow();
    // and any change to it is detected
    const flipped = `${iv}.${tag}.${ct!.slice(0, -2)}${ct!.endsWith('A') ? 'B' : 'A'}${ct!.slice(-1)}`;
    expect(() => decryptSecret(flipped, userId)).toThrow();
    // a fresh IV each time
    expect(encryptSecret(secret, userId)).not.toBe(encryptSecret(secret, userId));
  });

  it('production needs ADMIN_TOTP_KEY (32 bytes, base64); development uses a fixed key and warns once', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    const userId = '11111111-1111-4111-8111-111111111111';

    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('ADMIN_TOTP_KEY', '');
    expect(() => encryptSecret('JBSWY3DPEHPK3PXP', userId)).toThrow(/ADMIN_TOTP_KEY/);
    vi.stubEnv('ADMIN_TOTP_KEY', Buffer.alloc(16, 7).toString('base64'));
    expect(() => encryptSecret('JBSWY3DPEHPK3PXP', userId)).toThrow(/ADMIN_TOTP_KEY/);
    vi.stubEnv('ADMIN_TOTP_KEY', 'not base64 at all!');
    expect(() => encryptSecret('JBSWY3DPEHPK3PXP', userId)).toThrow(/ADMIN_TOTP_KEY/);
    vi.stubEnv('ADMIN_TOTP_KEY', key);
    const withKey = encryptSecret('JBSWY3DPEHPK3PXP', userId);
    expect(decryptSecret(withKey, userId)).toBe('JBSWY3DPEHPK3PXP');

    // the development key is another key: what it wrote doesn't open with the real one
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('ADMIN_TOTP_KEY', '');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const withDevKey = encryptSecret('JBSWY3DPEHPK3PXP', userId);
      expect(decryptSecret(withDevKey, userId)).toBe('JBSWY3DPEHPK3PXP');
      expect(() => decryptSecret(withKey, userId)).toThrow();
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('ADMIN_TOTP_KEY')).length).toBeLessThanOrEqual(1);
    } finally {
      warn.mockRestore();
    }
  });
});
