/**
 * A fake Clerk behind the same seam, so the suite never calls Clerk (spec §8).
 *
 * - **Tests** make one with `createFakeClerk()` and install it with `setClerkForTests(fake)`. They
 *   add users, sign one in (with a second factor some minutes ago, or none), issue session tokens
 *   for the desktop's exchange, and sign webhooks exactly the way Clerk does (Svix / Standard
 *   Webhooks: HMAC-SHA256 over `id.timestamp.body`, with the base64 secret after `whsec_`).
 * - **Fake mode** (`QUART_FAKE_CLERK=1`, development only; production refuses it) uses one shared
 *   instance whose session is the `quart_fake_clerk` cookie, and which also knows every
 *   `fakeClerkIdFor(email)` id (what the seeds store without Clerk keys) as that verified address.
 *   Anyone can forge that cookie: that is why it never runs in production, and why the cookie only
 *   counts on a request to a loopback host (run fake mode with `next dev -H 127.0.0.1`).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isLoopbackHost } from '@/server/loopback';
import { eventFromWebhook, type ClerkEvent, type ClerkSeam, type ClerkUserInfo } from './clerk-types';

/** Fake mode's session cookie. */
export const FAKE_SESSION_COOKIE = 'quart_fake_clerk';
/** The fake's own webhook secret: public on purpose, since only the fake accepts it. */
export const FAKE_WEBHOOK_SECRET = `whsec_${Buffer.from('quart-fake-clerk-webhook-secret').toString('base64')}`;
/** Clerk's tolerance for a webhook's timestamp (Standard Webhooks). */
const WEBHOOK_TOLERANCE_MS = 5 * 60_000;
const FAKE_ID_PREFIX = 'user_fake_';

const normalize = (email: string) => email.trim().toLowerCase();

/** The fake Clerk id the seeds give a person without Clerk keys; fake mode knows it as `email`. */
export function fakeClerkIdFor(email: string): string {
  return FAKE_ID_PREFIX + Buffer.from(normalize(email)).toString('base64url');
}

function emailOfFakeId(id: string): string | null {
  if (!id.startsWith(FAKE_ID_PREFIX)) return null;
  const email = Buffer.from(id.slice(FAKE_ID_PREFIX.length), 'base64url').toString('utf8');
  return /^[^\s@]+@[^\s@]+$/.test(email) ? email : null;
}

export interface FakeSession {
  userId: string;
  sessionId: string;
  /** When this session last passed a second factor; null if it never did. */
  secondFactorAt: Date | null;
  /**
   * When the password was last typed for this session (sign-in, or a reverification); null or
   * absent if never. Clerk wants it under 10 minutes old before it makes an authenticator key.
   */
  firstFactorAt?: Date | null;
}

/** Fake mode's cookie value for a session (base64url JSON). */
export function encodeFakeSession(session: FakeSession): string {
  return Buffer.from(
    JSON.stringify({
      u: session.userId,
      s: session.sessionId,
      f: session.secondFactorAt?.getTime() ?? null,
      p: session.firstFactorAt?.getTime() ?? null,
    }),
  ).toString('base64url');
}

export function decodeFakeSession(value: string | undefined): FakeSession | null {
  if (!value) return null;
  const time = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? new Date(v) : null);
  try {
    const raw = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as { u?: unknown; s?: unknown; f?: unknown; p?: unknown };
    if (typeof raw.u !== 'string' || !raw.u || typeof raw.s !== 'string' || !raw.s) return null;
    return { userId: raw.u, sessionId: raw.s, secondFactorAt: time(raw.f), firstFactorAt: time(raw.p) };
  } catch {
    return null;
  }
}

/**
 * Fake mode: the session is the request's `quart_fake_clerk` cookie (read through next/headers),
 * on a request to a loopback host only: nobody else on the network can sign in with a forged one.
 */
async function cookieSession(): Promise<FakeSession | null> {
  const { cookies, headers } = await import('next/headers');
  if (!isLoopbackHost((await headers()).get('host'))) return null;
  return decodeFakeSession((await cookies()).get(FAKE_SESSION_COOKIE)?.value);
}

async function clearCookieSession(): Promise<void> {
  const { cookies } = await import('next/headers');
  (await cookies()).delete(FAKE_SESSION_COOKIE);
}

export interface FakeUser extends ClerkUserInfo {
  password?: string;
}

interface FakeToken {
  userId: string;
  sessionId: string;
  azp: string;
  expiresAt: number;
}

export interface FakeClerkOptions {
  now?: () => Date;
  webhookSecret?: string;
  /**
   * Fake mode: the session is the `quart_fake_clerk` cookie, and `fakeClerkIdFor(email)` ids that
   * were never added are known as that verified address. Tests leave it off and use `signIn`.
   */
  fakeMode?: boolean;
}

export class FakeClerk implements ClerkSeam {
  readonly users = new Map<string, FakeUser>();
  /** Every seam method called, in order (for "Clerk was not asked" checks). */
  readonly calls: string[] = [];
  readonly deletedUsers: string[] = [];
  readonly webhookSecret: string;
  private readonly now: () => Date;
  private readonly fakeMode: boolean;
  /** The signed-in session (tests); fake mode reads its cookie instead. */
  private current: FakeSession | null = null;
  private readonly tokens = new Map<string, FakeToken>();
  private readonly endedSessions = new Set<string>();
  private nextId = 1;

  constructor(opts: FakeClerkOptions = {}) {
    this.now = opts.now ?? (() => new Date());
    this.webhookSecret = opts.webhookSecret ?? FAKE_WEBHOOK_SECRET;
    this.fakeMode = opts.fakeMode ?? false;
  }

  /* ---------- test controls ---------- */

  addUser(input: {
    email: string;
    id?: string;
    name?: string;
    emailVerified?: boolean;
    totpEnabled?: boolean;
    unsafeMetadata?: Record<string, unknown>;
    password?: string;
  }): FakeUser {
    const user: FakeUser = {
      id: input.id ?? `user_fake${this.nextId++}`,
      primaryEmail: input.email,
      emailVerified: input.emailVerified ?? true,
      name: input.name ?? '',
      totpEnabled: input.totpEnabled ?? false,
      unsafeMetadata: input.unsafeMetadata ?? {},
      ...(input.password !== undefined ? { password: input.password } : {}),
    };
    this.users.set(user.id, user);
    return user;
  }

  updateUser(id: string, patch: Partial<Omit<FakeUser, 'id'>>): void {
    const user = this.users.get(id);
    if (!user) throw new Error(`fake Clerk: no user ${id}`);
    this.users.set(id, { ...user, ...patch });
  }

  /** Signs `userId` in, with a second factor `secondFactorAgeMinutes` ago (or none). */
  signIn(userId: string, opts: { secondFactorAgeMinutes?: number | null } = {}): { sessionId: string } {
    if (this.fakeMode) throw new Error('fake mode signs in through its cookie (encodeFakeSession)');
    const age = opts.secondFactorAgeMinutes;
    const session: FakeSession = {
      userId,
      sessionId: `sess_fake${this.nextId++}`,
      secondFactorAt: age === null || age === undefined ? null : new Date(this.now().getTime() - age * 60_000),
    };
    this.current = session;
    return { sessionId: session.sessionId };
  }

  /**
   * Ends a session, as Clerk's `signOutOfOtherSessions` or a sign-out elsewhere would (fake mode's
   * dev route: its cookie stops counting at once).
   */
  endSession(sessionId: string): void {
    this.endedSessions.add(sessionId);
    if (this.current?.sessionId === sessionId) this.current = null;
  }

  /** Whether a session has been ended (signed out, or ended by a password reset). */
  isEnded(sessionId: string): boolean {
    return this.endedSessions.has(sessionId);
  }

  /** A session token as Clerk's frontend would hand it to the desktop (`azp` = its origin). */
  issueSessionToken(opts: { userId: string; sessionId: string; azp: string; ttlMs?: number }): string {
    const token = `fake_jwt_${randomBytes(16).toString('base64url')}`;
    this.tokens.set(token, {
      userId: opts.userId,
      sessionId: opts.sessionId,
      azp: opts.azp,
      expiresAt: this.now().getTime() + (opts.ttlMs ?? 60_000),
    });
    return token;
  }

  /** A webhook request signed as Clerk signs it; `secret` and `timestamp` let a test forge a bad one. */
  signWebhook(payload: object, opts: { secret?: string; timestamp?: Date; id?: string } = {}): Request {
    const body = JSON.stringify(payload);
    const id = opts.id ?? `msg_${randomBytes(8).toString('hex')}`;
    const timestamp = String(Math.floor((opts.timestamp ?? this.now()).getTime() / 1000));
    const signature = sign(opts.secret ?? this.webhookSecret, id, timestamp, body);
    return new Request('http://localhost:3000/api/clerk/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'svix-id': id,
        'svix-timestamp': timestamp,
        'svix-signature': `v1,${signature}`,
      },
      body,
    });
  }

  /* ---------- the seam ---------- */

  async currentUserId(): Promise<string | null> {
    this.calls.push('currentUserId');
    const session = await this.session();
    return session?.userId ?? null;
  }

  async verifySessionToken(token: string, opts: { authorizedParties: string[] }): Promise<{ userId: string } | null> {
    this.calls.push('verifySessionToken');
    const found = this.tokens.get(token);
    if (!found) return null;
    if (found.expiresAt <= this.now().getTime()) return null;
    // no authorized party means no token at all (the live seam says the same)
    const parties = opts.authorizedParties.map((p) => p.trim()).filter(Boolean);
    if (!parties.includes(found.azp)) return null;
    if (this.endedSessions.has(found.sessionId)) return null;
    return { userId: found.userId };
  }

  async getUser(id: string): Promise<ClerkUserInfo | null> {
    this.calls.push('getUser');
    const user = this.users.get(id);
    if (user) {
      // what Clerk would answer: never the password
      const { id: userId, primaryEmail, emailVerified, name, totpEnabled, unsafeMetadata } = user;
      return { id: userId, primaryEmail, emailVerified, name, totpEnabled, unsafeMetadata };
    }
    const email = this.fakeMode ? emailOfFakeId(id) : null;
    return email
      ? { id, primaryEmail: email, emailVerified: true, name: '', totpEnabled: false, unsafeMetadata: {} }
      : null;
  }

  async findUserByEmail(email: string): Promise<ClerkUserInfo | null> {
    this.calls.push('findUserByEmail');
    const wanted = normalize(email);
    for (const user of this.users.values()) {
      if (user.primaryEmail && normalize(user.primaryEmail) === wanted) return this.getUser(user.id);
    }
    // fake mode knows every address as its `fakeClerkIdFor` account (with the demo password)
    return this.fakeMode ? this.getUser(fakeClerkIdFor(wanted)) : null;
  }

  async secondFactorAgeMinutes(): Promise<number | null> {
    this.calls.push('secondFactorAgeMinutes');
    const at = (await this.session())?.secondFactorAt;
    if (!at) return null;
    return Math.max(0, Math.floor((this.now().getTime() - at.getTime()) / 60_000));
  }

  async verifyWebhook(req: Request): Promise<ClerkEvent> {
    this.calls.push('verifyWebhook');
    const id = req.headers.get('svix-id')?.trim();
    const timestamp = req.headers.get('svix-timestamp')?.trim();
    const signatures = req.headers.get('svix-signature')?.trim();
    if (!id || !timestamp || !signatures) throw new Error('Missing required webhook headers');
    const seconds = Number(timestamp);
    if (!Number.isInteger(seconds) || Math.abs(this.now().getTime() - seconds * 1000) > WEBHOOK_TOLERANCE_MS) {
      throw new Error('Webhook timestamp is outside the tolerance');
    }
    const body = await req.text();
    const expected = Buffer.from(sign(this.webhookSecret, id, timestamp, body), 'base64');
    const ok = signatures.split(' ').some((entry) => {
      const [version, value] = entry.split(',');
      if (version !== 'v1' || !value) return false;
      const given = Buffer.from(value, 'base64');
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
    if (!ok) throw new Error('No matching webhook signature');
    const payload = JSON.parse(body) as { type?: unknown; data?: unknown };
    if (typeof payload.type !== 'string') throw new Error('Webhook payload without a type');
    return eventFromWebhook({ type: payload.type, data: payload.data });
  }

  async createUser(input: { email: string; password: string; name: string }): Promise<string> {
    this.calls.push('createUser');
    const email = normalize(input.email);
    for (const user of this.users.values()) {
      if (user.primaryEmail && normalize(user.primaryEmail) === email) {
        throw new Error('fake Clerk: that email address is taken (form_identifier_exists)');
      }
    }
    return this.addUser({ email, name: input.name.trim(), password: input.password }).id;
  }

  async deleteUser(id: string): Promise<void> {
    this.calls.push('deleteUser');
    this.users.delete(id);
    this.deletedUsers.push(id);
  }

  async signOut(): Promise<void> {
    this.calls.push('signOut');
    const session = await this.session();
    if (session) this.endedSessions.add(session.sessionId);
    this.current = null;
    if (this.fakeMode) await clearCookieSession();
  }

  private async session(): Promise<FakeSession | null> {
    if (!this.fakeMode) return this.current;
    const session = await cookieSession();
    return session && !this.endedSessions.has(session.sessionId) ? session : null;
  }
}

function sign(secret: string, id: string, timestamp: string, body: string): string {
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64');
  return createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
}

export function createFakeClerk(opts: FakeClerkOptions = {}): FakeClerk {
  return new FakeClerk(opts);
}

declare global {
  var __quartFakeClerk: FakeClerk | undefined;
}

/**
 * Fake mode's one instance (kept on globalThis, so Next's dev reloads keep its users). Never in
 * production, whatever the environment says: the build inlines NODE_ENV, so no setting at run time
 * can undo this check.
 */
export function fakeModeClerk(): FakeClerk {
  if (process.env.NODE_ENV === 'production') throw new Error('The fake Clerk never runs in production');
  globalThis.__quartFakeClerk ??= createFakeClerk({ fakeMode: true });
  return globalThis.__quartFakeClerk;
}
