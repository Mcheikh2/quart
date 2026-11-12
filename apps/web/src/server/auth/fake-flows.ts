/**
 * Fake mode's sign-in flows (Plan 3C Task 3): what the real Clerk does between the browser and its
 * Frontend API, played by the fake so the screens run end to end without keys. Only the dev route
 * `POST /api/dev/fake-clerk` uses it, and that route refuses everything outside development with
 * `QUART_FAKE_CLERK=1` on a loopback host. Never in production (the fake itself refuses).
 *
 * It follows Clerk's behaviour and error codes closely enough for the screens:
 * - sign-up: email + password (10 characters at least, not a known breached one), a 6-digit email
 *   code valid 10 minutes (a new one cancels the old; 5 wrong tries end it), then the session;
 * - sign-in: email + password (5 wrong tries lock the account for an hour), then the
 *   authenticator code or a single-use backup code for an account that has the authenticator;
 * - reset: the email, the reset code, the new password (other sessions end), then signed in;
 * - the seller, signed in: the password again when it is 10 minutes old or more (reverification),
 *   an authenticator key, the first code turning it on with ten backup codes (made again on
 *   request), and the 12-hour
 *   code (second-factor reverification). `session.age` makes the session's factors older, so a
 *   walk-through can reach the 12-hour check without waiting.
 * - the desktop: `session.token` gives the signed-in session's token (a minute, for the desktop's
 *   origin unless `azp` says another), which `POST /api/v1/auth/device-exchange` trades for a key.
 *
 * Accounts are the fake's own (signed up in this process) or, as the seeds without keys assume,
 * every Quart user: one known by its address, with the demo password (`FAKE_DEFAULT_PASSWORD`,
 * the seeds' `DEMO_PASSWORD`). Accounts listed in `QUART_FAKE_CLERK_TOTP` (comma-separated
 * addresses) have the authenticator: its code is always `FAKE_TOTP_CODE`, and the backup codes
 * are `FAKE_BACKUP_CODES` (or the ten the setup made). Every emailed code goes to the dev outbox
 * and the server log.
 */
import { randomBytes, randomInt } from 'node:crypto';
import type { FlowError, SignInState, SignUpState } from '@/app/(auth)/flow-types';
import { clerkMode, desktopOrigin } from '@/server/env';
import { isLoopbackHost } from '@/server/loopback';
import { fakeClerkIdFor, type FakeClerk, type FakeSession, type FakeUser } from './clerk-fake';

export const FAKE_DEFAULT_PASSWORD = 'demo-password-1';
export const FAKE_TOTP_CODE = '424242';
export const FAKE_BACKUP_CODES = ['k7mp3xq2', '4hdwtn8c', 'r9vb2kzt', 'm3qx8wfa', 'p6jt4ncy'] as const;
/** Passwords the fake treats as found in a breach (Clerk checks HaveIBeenPwned). */
export const FAKE_BREACHED_PASSWORDS = ['password1234', 'motdepasse123', 'azertyuiop123', '1234567890'] as const;

const CODE_TTL_MS = 10 * 60_000;
const CODE_TRIES = 5;
const PASSWORD_TRIES = 5;
const LOCKOUT_MS = 60 * 60_000;
const MIN_PASSWORD = 10;
/** Clerk makes an authenticator key only for a password typed in the last 10 minutes. */
const PASSWORD_FRESH_MS = 10 * 60_000;
const BACKUP_CODE_COUNT = 10;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const LOWER_ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
const pick = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join('');

const normalize = (email: string) => email.trim().toLowerCase();
const isEmail = (email: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

interface Code {
  value: string;
  sentAt: number;
  tries: number;
}

interface SignUpAttempt {
  emailAddress: string;
  password: string;
  unsafeMetadata: Record<string, unknown>;
  code: Code;
}

interface SignInAttempt {
  identifier: string;
  accountId: string;
  status: 'needs_first_factor' | 'needs_second_factor' | 'needs_new_password';
  firstFactor: 'password' | 'reset_password_email_code';
  code?: Code;
}

interface Client {
  signUp?: SignUpAttempt;
  signIn?: SignInAttempt;
}

/** An account as the fake sees it at sign-in. */
interface Account {
  id: string;
  email: string;
  password: string;
  totp: boolean;
}

export interface FakeFlowDeps {
  fake: FakeClerk;
  now: () => Date;
  /** The Quart user with this (normalised) address, if any: fake mode's implicit accounts. */
  quartUser: (email: string) => Promise<{ clerkUserId: string | null } | null>;
  /** Delivers a code, as Clerk's email would (the dev outbox and the server log). */
  sendCode: (to: string, code: string, purpose: 'sign_up' | 'reset_password' | 'sign_in') => Promise<void>;
  /** Addresses whose account has the authenticator (`QUART_FAKE_CLERK_TOTP`). */
  totpEmails?: () => string[];
}

/** What the dev route answers, plus what it must do with the cookies. */
export interface FakeFlowReply {
  body: unknown;
  /** Start this session, or update it (set `quart_fake_clerk`). */
  session?: FakeSession;
  /** End the current session (clear `quart_fake_clerk`). */
  signOut?: boolean;
}

const fail = (code: string, extra: Partial<FlowError> = {}): FakeFlowReply => ({ body: { ok: false, error: { code, ...extra } } });
const ok = (status: string): FakeFlowReply => ({ body: { ok: true, status } });

export class FakeFlows {
  private readonly clients = new Map<string, Client>();
  private readonly failedPasswords = new Map<string, number>();
  private readonly lockedUntil = new Map<string, number>();
  private readonly usedBackupCodes = new Map<string, Set<string>>();
  /** The backup codes the seller's setup made, per account (others use FAKE_BACKUP_CODES). */
  private readonly backupCodes = new Map<string, string[]>();
  /** An authenticator key made and not yet turned on, per account. */
  private readonly pendingTotp = new Map<string, string>();
  private readonly sessionsByUser = new Map<string, Set<string>>();

  constructor(private readonly deps: FakeFlowDeps) {}

  private client(id: string): Client {
    let c = this.clients.get(id);
    if (!c) {
      c = {};
      this.clients.set(id, c);
    }
    return c;
  }

  private now(): number {
    return this.deps.now().getTime();
  }

  private newCode(): Code {
    return { value: String(randomInt(0, 1_000_000)).padStart(6, '0'), sentAt: this.now(), tries: 0 };
  }

  /** Checks a code as Clerk does: wrong, expired, too many tries; `null` when right. */
  private checkCode(code: Code | undefined, given: string): FlowError | null {
    if (!code) return { code: 'verification_missing' };
    if (this.now() - code.sentAt > CODE_TTL_MS) return { code: 'verification_expired' };
    if (code.tries >= CODE_TRIES) return { code: 'verification_failed' };
    if (given.replace(/\s/g, '') !== code.value) {
      code.tries += 1;
      return { code: code.tries >= CODE_TRIES ? 'verification_failed' : 'form_code_incorrect' };
    }
    return null;
  }

  private ownUser(email: string): FakeUser | undefined {
    for (const user of this.deps.fake.users.values()) {
      if (user.primaryEmail && normalize(user.primaryEmail) === email) return user;
    }
    return undefined;
  }

  private hasTotp(email: string): boolean {
    return (this.deps.totpEmails?.() ?? []).map(normalize).includes(email);
  }

  /** The account behind an address: one signed up here, else a Quart user with the demo password. */
  private async account(email: string): Promise<Account | null> {
    const own = this.ownUser(email);
    if (own) {
      return { id: own.id, email, password: own.password ?? FAKE_DEFAULT_PASSWORD, totp: own.totpEnabled || this.hasTotp(email) };
    }
    const quart = await this.deps.quartUser(email);
    if (!quart) return null;
    return { id: quart.clerkUserId ?? fakeClerkIdFor(email), email, password: FAKE_DEFAULT_PASSWORD, totp: this.hasTotp(email) };
  }

  /** The account a signed-in session belongs to. */
  private async sessionAccount(session: FakeSession): Promise<Account | null> {
    const email = (await this.deps.fake.getUser(session.userId))?.primaryEmail;
    return email ? this.account(normalize(email)) : null;
  }

  /** The lockout, if on: Clerk refuses every factor until it ends. */
  private locked(accountId: string): FakeFlowReply | null {
    const until = this.lockedUntil.get(accountId) ?? 0;
    return until > this.now() ? fail('user_locked', { lockedUntil: until }) : null;
  }

  /** One more failed factor; the fifth in a row locks the account for an hour. */
  private failure(accountId: string, code: string): FakeFlowReply {
    const tries = (this.failedPasswords.get(accountId) ?? 0) + 1;
    this.failedPasswords.set(accountId, tries);
    if (tries < PASSWORD_TRIES) return fail(code);
    const until = this.now() + LOCKOUT_MS;
    this.lockedUntil.set(accountId, until);
    this.failedPasswords.delete(accountId);
    return fail('user_locked', { lockedUntil: until });
  }

  /** An authenticator code, or a backup code (single use; the setup's own, else the fixed ones). */
  private secondFactorIsRight(accountId: string, strategy: string, typed: string): boolean {
    const code = typed.replace(/[\s-]/g, '').toLowerCase();
    if (strategy === 'totp') return code === FAKE_TOTP_CODE;
    if (strategy !== 'backup_code') return false;
    const used = this.usedBackupCodes.get(accountId) ?? new Set<string>();
    const codes: readonly string[] = this.backupCodes.get(accountId) ?? FAKE_BACKUP_CODES;
    if (!codes.includes(code) || used.has(code)) return false;
    used.add(code);
    this.usedBackupCodes.set(accountId, used);
    return true;
  }

  /** Gives the account the authenticator, as Clerk's user then has it (`totpEnabled`). */
  private turnOnTotp(account: Account): void {
    if (this.deps.fake.users.has(account.id)) this.deps.fake.updateUser(account.id, { totpEnabled: true });
    else this.deps.fake.addUser({ id: account.id, email: account.email, emailVerified: true, password: account.password, totpEnabled: true });
  }

  /** Ten new single-use backup codes for the account; the ones it had stop working. */
  private newBackupCodes(accountId: string): string[] {
    const codes = new Set<string>();
    while (codes.size < BACKUP_CODE_COUNT) codes.add(pick(LOWER_ALNUM, 8));
    this.backupCodes.set(accountId, [...codes]);
    this.usedBackupCodes.delete(accountId);
    return [...codes];
  }

  private passwordProblem(password: string): string | null {
    if (password.length < MIN_PASSWORD) return 'form_password_length_too_short';
    if ((FAKE_BREACHED_PASSWORDS as readonly string[]).includes(password)) return 'form_password_pwned';
    return null;
  }

  private signedIn(clientId: string, userId: string, secondFactor: boolean): FakeFlowReply {
    const sessionId = `sess_fake_${randomBytes(9).toString('base64url')}`;
    const own = this.sessionsByUser.get(userId) ?? new Set<string>();
    own.add(sessionId);
    this.sessionsByUser.set(userId, own);
    const c = this.client(clientId);
    delete c.signIn;
    delete c.signUp;
    // every way in here typed the password just now
    const now = this.deps.now();
    return {
      body: { ok: true, status: 'signed_in' },
      session: { userId, sessionId, secondFactorAt: secondFactor ? now : null, firstFactorAt: now },
    };
  }

  /* ---------- the operations ---------- */

  /** One operation for the browser `clientId`, signed in as `current` (its session cookie) or not. */
  async handle(clientId: string, input: unknown, current: FakeSession | null): Promise<FakeFlowReply> {
    const body = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
    const str = (key: string) => (typeof body[key] === 'string' ? (body[key] as string) : '');
    const c = this.client(clientId);

    switch (body.op) {
      case 'state':
        return { body: { signUp: this.signUpState(c), signIn: this.signInState(c) } };

      /* sign-up */
      case 'signUp.start': {
        const email = normalize(str('emailAddress'));
        if (!isEmail(email)) return fail('form_param_format_invalid');
        const problem = this.passwordProblem(str('password'));
        if (problem) return fail(problem);
        if (await this.account(email)) return fail('form_identifier_exists');
        const meta = typeof body.unsafeMetadata === 'object' && body.unsafeMetadata !== null ? body.unsafeMetadata : {};
        c.signUp = { emailAddress: email, password: str('password'), unsafeMetadata: { ...(meta as object) }, code: this.newCode() };
        await this.deps.sendCode(email, c.signUp.code.value, 'sign_up');
        return ok('code_sent');
      }
      case 'signUp.resend': {
        if (!c.signUp) return fail('sign_up_missing');
        c.signUp.code = this.newCode();
        await this.deps.sendCode(c.signUp.emailAddress, c.signUp.code.value, 'sign_up');
        return ok('code_sent');
      }
      case 'signUp.verify': {
        const attempt = c.signUp;
        if (!attempt) return fail('sign_up_missing');
        const wrong = this.checkCode(attempt.code, str('code'));
        if (wrong) return { body: { ok: false, error: wrong } };
        // a second account for the address in the meantime: Clerk refuses it too
        if (this.ownUser(attempt.emailAddress)) return fail('form_identifier_exists');
        const user = this.deps.fake.addUser({
          id: fakeClerkIdFor(attempt.emailAddress),
          email: attempt.emailAddress,
          emailVerified: true,
          password: attempt.password,
          unsafeMetadata: attempt.unsafeMetadata,
        });
        return this.signedIn(clientId, user.id, false);
      }

      /* sign-in */
      case 'signIn.password': {
        const email = normalize(str('emailAddress'));
        const account = isEmail(email) ? await this.account(email) : null;
        if (!account) return fail('form_identifier_not_found');
        const locked = this.locked(account.id);
        if (locked) return locked;
        if (str('password') !== account.password) return this.failure(account.id, 'form_password_incorrect');
        this.failedPasswords.delete(account.id);
        if (account.totp) {
          c.signIn = { identifier: email, accountId: account.id, status: 'needs_second_factor', firstFactor: 'password' };
          return ok('needs_second_factor');
        }
        return this.signedIn(clientId, account.id, false);
      }
      case 'signIn.secondFactor': {
        const attempt = c.signIn;
        if (!attempt || attempt.status !== 'needs_second_factor') return fail('sign_in_missing');
        const locked = this.locked(attempt.accountId);
        if (locked) return locked;
        if (!this.secondFactorIsRight(attempt.accountId, str('strategy'), str('code'))) {
          return this.failure(attempt.accountId, 'form_code_incorrect');
        }
        this.failedPasswords.delete(attempt.accountId);
        return this.signedIn(clientId, attempt.accountId, true);
      }
      case 'signIn.restart':
        delete c.signIn;
        return { body: { ok: true, status: 'restarted' } };

      /* reset */
      case 'reset.start': {
        const email = normalize(str('emailAddress'));
        const account = isEmail(email) ? await this.account(email) : null;
        if (!account) return fail('form_identifier_not_found');
        c.signIn = {
          identifier: email,
          accountId: account.id,
          status: 'needs_first_factor',
          firstFactor: 'reset_password_email_code',
          code: this.newCode(),
        };
        await this.deps.sendCode(email, c.signIn.code!.value, 'reset_password');
        return ok('code_sent');
      }
      case 'reset.resend': {
        const attempt = c.signIn;
        if (!attempt || attempt.firstFactor !== 'reset_password_email_code' || attempt.status !== 'needs_first_factor') {
          return fail('sign_in_missing');
        }
        attempt.code = this.newCode();
        await this.deps.sendCode(attempt.identifier, attempt.code.value, 'reset_password');
        return ok('code_sent');
      }
      case 'reset.verify': {
        const attempt = c.signIn;
        if (!attempt || attempt.firstFactor !== 'reset_password_email_code') return fail('sign_in_missing');
        if (attempt.status === 'needs_new_password') return ok('needs_new_password');
        const wrong = this.checkCode(attempt.code, str('code'));
        if (wrong) return { body: { ok: false, error: wrong } };
        attempt.status = 'needs_new_password';
        delete attempt.code;
        return ok('needs_new_password');
      }
      case 'reset.password': {
        const attempt = c.signIn;
        if (!attempt || attempt.status !== 'needs_new_password') return fail('sign_in_missing');
        const password = str('password');
        const problem = this.passwordProblem(password);
        if (problem) return fail(problem);
        const own = this.deps.fake.users.get(attempt.accountId);
        if (own) this.deps.fake.updateUser(attempt.accountId, { password });
        else this.deps.fake.addUser({ id: attempt.accountId, email: attempt.identifier, emailVerified: true, password });
        // signOutOfOtherSessions: every web session of the account ends (desktop device keys are Quart's)
        if (body.signOutOfOtherSessions === true) {
          for (const sid of this.sessionsByUser.get(attempt.accountId) ?? []) {
            if (sid !== current?.sessionId) this.deps.fake.endSession(sid);
          }
        }
        this.lockedUntil.delete(attempt.accountId);
        this.failedPasswords.delete(attempt.accountId);
        if (this.hasTotp(attempt.identifier) || this.deps.fake.users.get(attempt.accountId)?.totpEnabled) {
          attempt.status = 'needs_second_factor';
          attempt.firstFactor = 'password';
          return ok('needs_second_factor');
        }
        return this.signedIn(clientId, attempt.accountId, false);
      }

      case 'signOut':
        if (current) this.deps.fake.endSession(current.sessionId);
        return { body: { ok: true, status: 'signed_out' }, signOut: true };

      /* the seller, signed in */
      case 'seller.state':
        return { body: { passwordIsStale: this.passwordIsStale(current) } };
      case 'seller.confirmPassword': {
        const account = current && (await this.sessionAccount(current));
        if (!current || !account) return fail('signed_out');
        const locked = this.locked(account.id);
        if (locked) return locked;
        if (str('password') !== account.password) return this.failure(account.id, 'form_password_incorrect');
        this.failedPasswords.delete(account.id);
        return { body: { ok: true, status: 'confirmed' }, session: { ...current, firstFactorAt: this.deps.now() } };
      }
      case 'seller.createTotp': {
        const account = current && (await this.sessionAccount(current));
        if (!current || !account) return fail('signed_out');
        if (this.passwordIsStale(current)) return fail('session_reverification_required');
        const secret = pick(BASE32, 32);
        this.pendingTotp.set(account.id, secret);
        const label = `Quart:${encodeURIComponent(account.email)}`;
        return {
          body: { ok: true, status: 'created', secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=Quart&algorithm=SHA1&digits=6&period=30` },
        };
      }
      case 'seller.enableTotp': {
        const account = current && (await this.sessionAccount(current));
        if (!current || !account) return fail('signed_out');
        if (!this.pendingTotp.has(account.id)) return fail('totp_missing');
        const locked = this.locked(account.id);
        if (locked) return locked;
        if (str('code').replace(/\s/g, '') !== FAKE_TOTP_CODE) return this.failure(account.id, 'form_code_incorrect');
        this.failedPasswords.delete(account.id);
        this.pendingTotp.delete(account.id);
        this.turnOnTotp(account);
        // the same code passed the session's second factor (Clerk's reverification)
        return {
          body: { ok: true, status: 'enabled', backupCodes: this.newBackupCodes(account.id) },
          session: { ...current, secondFactorAt: this.deps.now() },
        };
      }
      case 'seller.createBackupCodes': {
        const account = current && (await this.sessionAccount(current));
        if (!current || !account) return fail('signed_out');
        if (!account.totp) return fail('totp_missing');
        return { body: { ok: true, status: 'created', backupCodes: this.newBackupCodes(account.id) } };
      }
      case 'seller.verify': {
        const account = current && (await this.sessionAccount(current));
        if (!current || !account?.totp) return fail('signed_out');
        const locked = this.locked(account.id);
        if (locked) return locked;
        if (!this.secondFactorIsRight(account.id, str('strategy'), str('code'))) return this.failure(account.id, 'form_code_incorrect');
        this.failedPasswords.delete(account.id);
        return { body: { ok: true, status: 'verified' }, session: { ...current, secondFactorAt: this.deps.now() } };
      }
      case 'session.age': {
        // a walk-through's clock: the session's password and code as if typed `minutes` earlier
        if (!current) return fail('signed_out');
        const ms = (typeof body.minutes === 'number' && Number.isFinite(body.minutes) ? body.minutes : 0) * 60_000;
        const older = (at: Date | null | undefined) => (at ? new Date(at.getTime() - ms) : null);
        return {
          body: { ok: true, status: 'aged' },
          session: { ...current, firstFactorAt: older(current.firstFactorAt), secondFactorAt: older(current.secondFactorAt) },
        };
      }
      case 'session.token': {
        // the session's token, as Clerk's `session.getToken()` gives it in the desktop's sign-in
        // window (a minute; `azp` = the window's origin), for `POST /api/v1/auth/device-exchange`
        if (!current) return fail('signed_out');
        const token = this.deps.fake.issueSessionToken({
          userId: current.userId,
          sessionId: current.sessionId,
          azp: str('azp') || desktopOrigin(),
          ttlMs: 60_000,
        });
        return { body: { ok: true, status: 'token', token } };
      }

      default:
        return { body: { ok: false, error: { code: 'unknown_operation' } } };
    }
  }

  /** Whether Clerk would want the password again before making an authenticator key. */
  private passwordIsStale(session: FakeSession | null): boolean {
    const typed = session?.firstFactorAt?.getTime();
    return typed === undefined || this.now() - typed >= PASSWORD_FRESH_MS;
  }

  private signUpState(c: Client): SignUpState | null {
    return c.signUp ? { emailAddress: c.signUp.emailAddress, unsafeMetadata: c.signUp.unsafeMetadata } : null;
  }

  private signInState(c: Client): SignInState | null {
    return c.signIn ? { status: c.signIn.status, identifier: c.signIn.identifier, firstFactor: c.signIn.firstFactor } : null;
  }
}

export function createFakeFlows(deps: FakeFlowDeps): FakeFlows {
  return new FakeFlows(deps);
}

/**
 * Whether a request may use the fake's flows at all (the dev route's gate): development only
 * (`NODE_ENV`, inlined by the production build), fake mode (`QUART_FAKE_CLERK=1`), and a loopback
 * `Host`. Everything else is refused.
 */
export function fakeFlowsAllowed(req: { headers: Headers }): boolean {
  if (process.env.NODE_ENV !== 'development') return false;
  try {
    if (clerkMode() !== 'fake') return false;
  } catch {
    return false;
  }
  return isLoopbackHost(req.headers.get('host'));
}
