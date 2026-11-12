'use client';

/**
 * Every call the sign-in screens make to Clerk goes through this module (Plan 3C Task 3): one
 * `ClerkFlows` (`flow-types.ts`), two ways of doing it.
 *
 * - **Live:** Clerk Core 3's custom-flow API in the browser, the `signIn` / `signUp` futures from
 *   `useSignIn()` / `useSignUp()` with `finalize()`, and `useClerk().signOut()`. No prebuilt Clerk
 *   component and nothing from `/legacy`. Sign-up's bot check renders into `#clerk-captcha`. The
 *   seller's steps (Plan 3C Task 4) use the signed-in session and user from `useClerk()`: session
 *   reverification, and the user's `createTOTP` / `verifyTOTP` / `createBackupCode`.
 * - **Fake** (`QUART_FAKE_CLERK=1`, development only): the same steps through the dev route
 *   `POST /api/dev/fake-clerk`, which plays Clerk's Frontend API with the fake.
 *
 * The root layout picks the mode (`ClerkFlowsProvider`); the screens call `useFlows()` and never
 * know which. A finished step (`signed_in`) means the session is active: Quart's server takes over
 * from there (`/`, which sends each account to its place, or the finishing server actions).
 */
import { useRouter } from 'next/navigation';
import { createContext, createElement, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react';
import { useClerk, useSignIn, useSignUp } from '@clerk/nextjs';
import type { ClerkFlows, FlowError, Outcome, SecondFactor, SignedIn, SignInState, SignUpState } from './flow-types';

export type { ClerkFlows, FlowError, Outcome, SignInState, SignUpState } from './flow-types';

/* ---------- errors ---------- */

/**
 * A Clerk error, whatever its shape (`ClerkAPIResponseError` with `errors[]`, a `ClerkError`, a
 * network failure), as `{ code, lockedUntil? }`.
 */
export function flowError(err: unknown): FlowError {
  const first = (err as { errors?: Array<{ code?: unknown; meta?: Record<string, unknown> }> } | null)?.errors?.[0];
  const raw = first?.code ?? (err as { code?: unknown } | null)?.code;
  const code = typeof raw === 'string' && raw ? raw : 'unknown';
  const seconds = Number(first?.meta?.lockoutExpiresInSeconds ?? first?.meta?.lockout_expires_in_seconds);
  return Number.isFinite(seconds) && seconds > 0 ? { code, lockedUntil: Date.now() + seconds * 1000 } : { code };
}

const failed = (err: unknown): { ok: false; error: FlowError } => ({ ok: false, error: flowError(err) });
const unexpected = (status: string): { ok: false; error: FlowError } => ({ ok: false, error: { code: `unexpected_${status}` } });

/* ---------- live: Clerk Core 3 futures ---------- */

type LiveSignIn = ReturnType<typeof useSignIn>['signIn'];
type LiveSignUp = ReturnType<typeof useSignUp>['signUp'];
type LiveClerk = ReturnType<typeof useClerk>;

interface Live {
  signIn: LiveSignIn;
  signUp: LiveSignUp;
  clerk: LiveClerk;
}

/** Waits for clerk-js to load (the futures' methods wait by themselves; their fields don't). */
async function loaded(clerk: LiveClerk): Promise<void> {
  for (let i = 0; !clerk.loaded && i < 300; i++) await new Promise((r) => setTimeout(r, 50));
}

/** Runs one future call; a returned or thrown error becomes a failed outcome. */
async function step<S extends string>(
  call: () => Promise<{ error: unknown }>,
  then: () => Promise<Outcome<S>> | Outcome<S>,
): Promise<Outcome<S>> {
  try {
    const { error } = await call();
    if (error) return failed(error);
    return await then();
  } catch (err) {
    return failed(err);
  }
}

/** Runs calls on Clerk's session or user resources (these throw); a thrown error is a failed outcome. */
async function attempt<O>(run: () => Promise<O>): Promise<O | { ok: false; error: FlowError }> {
  try {
    return await run();
  } catch (err) {
    return failed(err);
  }
}

// Quart routes after a sign-in itself, so finalize() only makes the session active.
const stay = async () => {};

/**
 * How old the password may be before Clerk asks for it again to make an authenticator key: its
 * "strict" reverification for sensitive actions (spec §5.3).
 */
const PASSWORD_FRESH_MINUTES = 10;

export function liveFlows(get: () => Live): ClerkFlows {
  const finalizeIn = async (): Promise<Outcome<SignedIn>> => step(() => get().signIn.finalize({ navigate: stay }), () => ({ ok: true, status: 'signed_in' }));
  const finalizeUp = async (): Promise<Outcome<SignedIn>> => step(() => get().signUp.finalize({ navigate: stay }), () => ({ ok: true, status: 'signed_in' }));
  /** After a first or second factor: active session, or where the attempt stands. */
  const afterSignIn = async (): Promise<Outcome<SignedIn | 'needs_second_factor' | 'needs_client_trust'>> => {
    const { signIn } = get();
    if (signIn.status === 'complete') return finalizeIn();
    if (signIn.status === 'needs_second_factor') return { ok: true, status: 'needs_second_factor' };
    if (signIn.status === 'needs_client_trust') {
      // a new device: Clerk wants an email code before it trusts it
      return step(() => get().signIn.mfa.sendEmailCode(), () => ({ ok: true, status: 'needs_client_trust' }));
    }
    return unexpected(signIn.status);
  };

  /** The signed-in session and its user (the seller's steps need both); `signed_out` without. */
  const signedOut = () => Object.assign(new Error('signed out'), { code: 'signed_out' });
  const session = () => {
    const s = get().clerk.session;
    if (!s) throw signedOut();
    return s;
  };
  const user = () => {
    const u = get().clerk.user;
    if (!u) throw signedOut();
    return u;
  };
  /** The session whose second-factor reverification has started. */
  let reverifying: string | null = null;

  return {
    mode: 'live',
    signUp: {
      async state(): Promise<SignUpState | null> {
        await loaded(get().clerk);
        const { signUp } = get();
        if (signUp.status !== 'missing_requirements' || !signUp.emailAddress) return null;
        if (!signUp.unverifiedFields.includes('email_address')) return null;
        return { emailAddress: signUp.emailAddress, unsafeMetadata: { ...(signUp.unsafeMetadata as Record<string, unknown>) } };
      },
      start: ({ emailAddress, password, unsafeMetadata }) =>
        step(
          () => get().signUp.password({ emailAddress, password, unsafeMetadata }),
          () => step(() => get().signUp.verifications.sendEmailCode(), () => ({ ok: true, status: 'code_sent' })),
        ),
      resendCode: () => step(() => get().signUp.verifications.sendEmailCode(), () => ({ ok: true, status: 'code_sent' })),
      verifyCode: (code) =>
        step(
          () => get().signUp.verifications.verifyEmailCode({ code }),
          () => (get().signUp.status === 'complete' ? finalizeUp() : unexpected(get().signUp.status)),
        ),
    },
    signIn: {
      async state(): Promise<SignInState | null> {
        await loaded(get().clerk);
        const { signIn } = get();
        if (!signIn.id || signIn.status === 'complete' || signIn.status === 'needs_identifier') return null;
        return {
          status: signIn.status,
          identifier: signIn.identifier,
          firstFactor: signIn.firstFactorVerification?.strategy ?? null,
        };
      },
      password: ({ emailAddress, password }) => step(() => get().signIn.password({ emailAddress, password }), afterSignIn),
      secondFactor: ({ strategy, code }: { strategy: SecondFactor; code: string }) => {
        const mfa = get().signIn.mfa;
        const call =
          strategy === 'totp'
            ? () => mfa.verifyTOTP({ code })
            : strategy === 'backup_code'
              ? () => mfa.verifyBackupCode({ code })
              : () => mfa.verifyEmailCode({ code });
        return step(call, () => (get().signIn.status === 'complete' ? finalizeIn() : unexpected(get().signIn.status)));
      },
      resendEmailCode: () => step(() => get().signIn.mfa.sendEmailCode(), () => ({ ok: true, status: 'code_sent' })),
      async restart() {
        try {
          await get().signIn.reset();
        } catch {
          // nothing to drop
        }
      },
    },
    reset: {
      start: (emailAddress) =>
        step(
          () => get().signIn.create({ identifier: emailAddress }),
          () => step(() => get().signIn.resetPasswordEmailCode.sendCode(), () => ({ ok: true, status: 'code_sent' })),
        ),
      resendCode: () => step(() => get().signIn.resetPasswordEmailCode.sendCode(), () => ({ ok: true, status: 'code_sent' })),
      verifyCode: (code) =>
        step(
          () => get().signIn.resetPasswordEmailCode.verifyCode({ code }),
          () => (get().signIn.status === 'needs_new_password' ? { ok: true, status: 'needs_new_password' } : unexpected(get().signIn.status)),
        ),
      newPassword: (password) =>
        step<SignedIn | 'needs_second_factor'>(
          // the account's OTHER web sessions end; the desktop's device keys are Quart's, untouched
          () => get().signIn.resetPasswordEmailCode.submitPassword({ password, signOutOfOtherSessions: true }),
          async () => {
            const status = get().signIn.status;
            if (status === 'complete') return finalizeIn();
            if (status === 'needs_second_factor') return { ok: true, status: 'needs_second_factor' } as const;
            return unexpected(status);
          },
        ),
    },
    seller: {
      async passwordIsStale() {
        await loaded(get().clerk);
        const age = get().clerk.session?.factorVerificationAge?.[0];
        return typeof age !== 'number' || age < 0 || age >= PASSWORD_FRESH_MINUTES;
      },
      confirmPassword: (password) =>
        attempt(async () => {
          const s = session();
          await s.startVerification({ level: 'first_factor' });
          const v = await s.attemptFirstFactorVerification({ strategy: 'password', password });
          return v.status === 'complete' ? { ok: true as const, status: 'confirmed' as const } : unexpected(v.status);
        }),
      createTotp: () =>
        attempt(async () => {
          const totp = await user().createTOTP();
          return totp.secret && totp.uri
            ? { ok: true as const, status: 'created' as const, secret: totp.secret, uri: totp.uri }
            : unexpected('totp_without_secret');
        }),
      enableTotp: (code) =>
        attempt(async () => {
          const u = user();
          const totp = await u.verifyTOTP({ code });
          // From here the authenticator is on, so nothing below may turn this into a failure (the
          // code can't be checked twice). Clerk hands the codes over with the first verification,
          // otherwise they are made now; if that fails, none: the screen says so and offers a retry.
          let backupCodes = totp.backupCodes ?? [];
          if (backupCodes.length === 0) {
            try {
              backupCodes = (await u.createBackupCode()).codes;
            } catch {
              backupCodes = [];
            }
          }
          try {
            // the same code as the session's second factor, so the seller is in at once
            const s = session();
            await s.startVerification({ level: 'second_factor' });
            const v = await s.attemptSecondFactorVerification({ strategy: 'totp', code });
            if (v.status === 'complete') await s.getToken({ skipCache: true });
          } catch {
            // Clerk takes a code once: the 12-hour code step then asks for the next one
          }
          return { ok: true as const, status: 'enabled' as const, backupCodes };
        }),
      createBackupCodes: () =>
        attempt(async () => ({ ok: true as const, status: 'created' as const, backupCodes: (await user().createBackupCode()).codes })),
      async verify({ strategy, code }) {
        try {
          const s = session();
          // one reverification per session, then each code tried against it
          if (reverifying !== s.id) {
            await s.startVerification({ level: 'second_factor' });
            reverifying = s.id;
          }
          const v = await s.attemptSecondFactorVerification({ strategy, code });
          if (v.status !== 'complete') return unexpected(v.status);
          // the session's token carries the new factor age from now on (Quart's server reads it)
          await s.getToken({ skipCache: true });
          return { ok: true, status: 'verified' };
        } catch (err) {
          const out = failed(err);
          // anything but a wrong code (an expired check, say) starts a new one next time
          if (out.error.code !== 'form_code_incorrect') reverifying = null;
          return out;
        }
      },
    },
    async signOut() {
      await get().clerk.signOut();
    },
  };
}

/** The latest futures, set after each render and read at each step (from a handler or an effect). */
class Latest {
  private value: Live | null = null;
  set(value: Live): void {
    this.value = value;
  }
  readonly get = (): Live => {
    if (!this.value) throw new Error('Clerk flows used before the provider mounted');
    return this.value;
  };
}

function LiveFlowsProvider({ children }: { children: ReactNode }) {
  const { signIn } = useSignIn();
  const { signUp } = useSignUp();
  const clerk = useClerk();
  // One flows object for the page's life (a screen's effect keyed on it must not run again), over
  // the latest futures (the hooks re-render as Clerk's signals change).
  const [{ latest, flows }] = useState(() => {
    const box = new Latest();
    return { latest: box, flows: liveFlows(box.get) };
  });
  useLayoutEffect(() => {
    latest.set({ signIn, signUp, clerk });
  });
  return createElement(FlowsContext.Provider, { value: flows }, children);
}

/* ---------- fake: the dev route ---------- */

const FAKE_ROUTE = '/api/dev/fake-clerk';

async function fakeCall<T>(op: string, body: object = {}): Promise<T> {
  const res = await fetch(FAKE_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ op, ...body }),
  });
  if (!res.ok) return { ok: false, error: { code: `http_${res.status}` } } as T;
  return (await res.json()) as T;
}

async function fakeOutcome<S extends string, D extends object = object>(op: string, body: object = {}): Promise<Outcome<S, D>> {
  try {
    return await fakeCall<Outcome<S, D>>(op, body);
  } catch (err) {
    return failed(err);
  }
}

export function fakeFlows(): ClerkFlows {
  const state = () => fakeCall<{ signUp: SignUpState | null; signIn: SignInState | null }>('state').catch(() => ({ signUp: null, signIn: null }));
  return {
    mode: 'fake',
    signUp: {
      state: async () => (await state()).signUp,
      start: (input) => fakeOutcome('signUp.start', input),
      resendCode: () => fakeOutcome('signUp.resend'),
      verifyCode: (code) => fakeOutcome('signUp.verify', { code }),
    },
    signIn: {
      state: async () => (await state()).signIn,
      password: (input) => fakeOutcome('signIn.password', input),
      secondFactor: (input) => fakeOutcome('signIn.secondFactor', input),
      resendEmailCode: () => fakeOutcome('signIn.resendEmailCode'),
      async restart() {
        await fakeOutcome('signIn.restart');
      },
    },
    reset: {
      start: (emailAddress) => fakeOutcome('reset.start', { emailAddress }),
      resendCode: () => fakeOutcome('reset.resend'),
      verifyCode: (code) => fakeOutcome('reset.verify', { code }),
      newPassword: (password) => fakeOutcome('reset.password', { password, signOutOfOtherSessions: true }),
    },
    seller: {
      passwordIsStale: async () =>
        (await fakeCall<{ passwordIsStale?: boolean }>('seller.state').catch(() => ({ passwordIsStale: true }))).passwordIsStale !== false,
      confirmPassword: (password) => fakeOutcome('seller.confirmPassword', { password }),
      createTotp: () => fakeOutcome('seller.createTotp'),
      enableTotp: (code) => fakeOutcome('seller.enableTotp', { code }),
      createBackupCodes: () => fakeOutcome('seller.createBackupCodes'),
      verify: (input) => fakeOutcome('seller.verify', input),
    },
    async signOut() {
      const res = await fakeOutcome('signOut');
      if (!res.ok) throw new Error(res.error.code);
    },
  };
}

function FakeFlowsProvider({ children }: { children: ReactNode }) {
  const flows = useMemo(() => fakeFlows(), []);
  return createElement(FlowsContext.Provider, { value: flows }, children);
}

/* ---------- the provider and the hooks ---------- */

const FlowsContext = createContext<ClerkFlows | null>(null);

/**
 * Where a screen goes next. `reload`: a whole new page load (after a sign-in, to `/`, which sends
 * the account to its place; after a sign-out), so the layout, the language and Clerk's state all
 * start from the new session.
 */
export type Navigate = (path: string, opts?: { reload?: boolean }) => void;

const NavigateContext = createContext<Navigate | null>(null);

function NavigateProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const navigate = useMemo<Navigate>(
    () => (path, opts) => {
      if (opts?.reload) window.location.assign(path);
      else router.push(path);
    },
    [router],
  );
  return createElement(NavigateContext.Provider, { value: navigate }, children);
}

/** Under the root layout: the real Clerk's flows (inside `<ClerkProvider>`), or fake mode's. */
export function ClerkFlowsProvider({ mode, children }: { mode: 'live' | 'fake'; children: ReactNode }) {
  return createElement(
    mode === 'live' ? LiveFlowsProvider : FakeFlowsProvider,
    null,
    createElement(NavigateProvider, null, children),
  );
}

/** The screens' way to the next page. */
export function useNavigate(): Navigate {
  return useContext(NavigateContext) ?? missing;
}

const missing = (): never => {
  throw new Error('No ClerkFlowsProvider above this screen (the root layout renders it)');
};

/** Without a provider (a static render), every step throws when called, never on render. */
const NO_FLOWS: ClerkFlows = {
  mode: 'fake',
  signUp: { state: missing, start: missing, resendCode: missing, verifyCode: missing },
  signIn: { state: missing, password: missing, secondFactor: missing, resendEmailCode: missing, restart: missing },
  reset: { start: missing, resendCode: missing, verifyCode: missing, newPassword: missing },
  seller: {
    passwordIsStale: missing,
    confirmPassword: missing,
    createTotp: missing,
    enableTotp: missing,
    createBackupCodes: missing,
    verify: missing,
  },
  signOut: missing,
};

/** The sign-in screens' way to Clerk. */
export function useFlows(): ClerkFlows {
  return useContext(FlowsContext) ?? NO_FLOWS;
}
