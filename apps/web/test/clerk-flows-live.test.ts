/**
 * The live side of `clerk-flows.ts` (Plan 3C Task 3): the calls the screens make on Clerk Core 3's
 * `signIn` / `signUp` futures, in order, and how their `{ error }` results and statuses become the
 * screens' outcomes. Clerk itself is never loaded: the futures here are stand-ins with Core 3's
 * shape (`@clerk/shared` types `SignInFutureResource` / `SignUpFutureResource`).
 */
import { describe, expect, it, vi } from 'vitest';

// the hooks the provider uses; never called here
vi.mock('@clerk/nextjs', () => ({ useClerk: vi.fn(), useSignIn: vi.fn(), useSignUp: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: vi.fn() }));

import { flowError, liveFlows } from '@/app/(auth)/clerk-flows';

type Calls = Array<[string, unknown?]>;

/** Stand-in futures that record each call and move the status the way Clerk does. */
function futures(script: { signIn?: Record<string, (arg: unknown) => { error?: unknown; status?: string }>; signUp?: Record<string, (arg: unknown) => { error?: unknown; status?: string }> } = {}) {
  const calls: Calls = [];
  const signInState = { status: 'needs_identifier', id: undefined as string | undefined, identifier: null as string | null };
  const signUpState = { status: 'missing_requirements', emailAddress: null as string | null, unverifiedFields: [] as string[], unsafeMetadata: {} };
  const run = (side: 'signIn' | 'signUp', name: string) => async (arg?: unknown) => {
    calls.push([`${side}.${name}`, arg]);
    const out = script[side]?.[name]?.(arg) ?? {};
    if (out.status) (side === 'signIn' ? signInState : signUpState).status = out.status;
    return { error: out.error ?? null };
  };
  const signIn = {
    get status() {
      return signInState.status;
    },
    get id() {
      return signInState.id;
    },
    get identifier() {
      return signInState.identifier;
    },
    firstFactorVerification: { strategy: null },
    create: run('signIn', 'create'),
    password: run('signIn', 'password'),
    finalize: run('signIn', 'finalize'),
    reset: run('signIn', 'reset'),
    mfa: {
      verifyTOTP: run('signIn', 'mfa.verifyTOTP'),
      verifyBackupCode: run('signIn', 'mfa.verifyBackupCode'),
      sendEmailCode: run('signIn', 'mfa.sendEmailCode'),
      verifyEmailCode: run('signIn', 'mfa.verifyEmailCode'),
    },
    resetPasswordEmailCode: {
      sendCode: run('signIn', 'resetPasswordEmailCode.sendCode'),
      verifyCode: run('signIn', 'resetPasswordEmailCode.verifyCode'),
      submitPassword: run('signIn', 'resetPasswordEmailCode.submitPassword'),
    },
  };
  const signUp = {
    get status() {
      return signUpState.status;
    },
    get emailAddress() {
      return signUpState.emailAddress;
    },
    get unverifiedFields() {
      return signUpState.unverifiedFields;
    },
    get unsafeMetadata() {
      return signUpState.unsafeMetadata;
    },
    password: run('signUp', 'password'),
    finalize: run('signUp', 'finalize'),
    verifications: {
      sendEmailCode: run('signUp', 'verifications.sendEmailCode'),
      verifyEmailCode: run('signUp', 'verifications.verifyEmailCode'),
    },
  };
  const clerk = { loaded: true, signOut: vi.fn(async () => void calls.push(['clerk.signOut'])) };
  const flows = liveFlows(() => ({ signIn, signUp, clerk }) as never);
  return { calls, flows, signInState, signUpState };
}

const apiError = (code: string, meta: Record<string, unknown> = {}) =>
  Object.assign(new Error(code), { clerkError: true, code: 'api_response_error', errors: [{ code, message: code, meta }] });

describe('liveFlows (Clerk Core 3 futures)', () => {
  it('sign-up: password() with the draft, then the email code; verified and complete, finalize()', async () => {
    const { calls, flows } = futures({ signUp: { 'verifications.verifyEmailCode': () => ({ status: 'complete' }) } });
    const meta = { companyName: 'Tabarka Design', ownerName: 'Lina Trabelsi', timezone: 'Africa/Tunis', locale: 'fr' };
    expect(await flows.signUp.start({ emailAddress: 'lina@tabarka-design.tn', password: 'long-enough-1', unsafeMetadata: meta })).toEqual({
      ok: true,
      status: 'code_sent',
    });
    expect(await flows.signUp.verifyCode('318042')).toEqual({ ok: true, status: 'signed_in' });
    expect(calls.map(([name]) => name)).toEqual([
      'signUp.password',
      'signUp.verifications.sendEmailCode',
      'signUp.verifications.verifyEmailCode',
      'signUp.finalize',
    ]);
    expect(calls[0]![1]).toEqual({ emailAddress: 'lina@tabarka-design.tn', password: 'long-enough-1', unsafeMetadata: meta });
    expect(calls[2]![1]).toEqual({ code: '318042' });
  });

  it("an error result stops the flow, with Clerk's code", async () => {
    const { calls, flows } = futures({ signUp: { password: () => ({ error: apiError('form_identifier_exists') }) } });
    expect(await flows.signUp.start({ emailAddress: 'a@b.tn', password: 'long-enough-1', unsafeMetadata: {} })).toEqual({
      ok: false,
      error: { code: 'form_identifier_exists' },
    });
    expect(calls.map(([name]) => name)).toEqual(['signUp.password']);
  });

  it('sign-in: password(); a second factor is the next step; a backup code then finalize()', async () => {
    const { calls, flows } = futures({
      signIn: {
        password: () => ({ status: 'needs_second_factor' }),
        'mfa.verifyBackupCode': () => ({ status: 'complete' }),
      },
    });
    expect(await flows.signIn.password({ emailAddress: 'camille@carthagestudio.tn', password: 'pw' })).toEqual({
      ok: true,
      status: 'needs_second_factor',
    });
    expect(await flows.signIn.secondFactor({ strategy: 'backup_code', code: 'k7mp3xq2' })).toEqual({ ok: true, status: 'signed_in' });
    expect(calls.map(([name]) => name)).toEqual(['signIn.password', 'signIn.mfa.verifyBackupCode', 'signIn.finalize']);
    expect(calls[1]![1]).toEqual({ code: 'k7mp3xq2' });
  });

  it('sign-in: complete at once is finalized; a new device (client trust) gets its email code sent', async () => {
    const a = futures({ signIn: { password: () => ({ status: 'complete' }) } });
    expect(await a.flows.signIn.password({ emailAddress: 'x@y.tn', password: 'pw' })).toEqual({ ok: true, status: 'signed_in' });
    expect(a.calls.map(([n]) => n)).toEqual(['signIn.password', 'signIn.finalize']);
    const b = futures({ signIn: { password: () => ({ status: 'needs_client_trust' }) } });
    expect(await b.flows.signIn.password({ emailAddress: 'x@y.tn', password: 'pw' })).toEqual({ ok: true, status: 'needs_client_trust' });
    expect(b.calls.map(([n]) => n)).toEqual(['signIn.password', 'signIn.mfa.sendEmailCode']);
  });

  it('reset: create(identifier), the reset code, verify, submitPassword ending the other sessions, finalize()', async () => {
    const { calls, flows } = futures({
      signIn: {
        create: () => ({ status: 'needs_first_factor' }),
        'resetPasswordEmailCode.verifyCode': () => ({ status: 'needs_new_password' }),
        'resetPasswordEmailCode.submitPassword': () => ({ status: 'complete' }),
      },
    });
    expect(await flows.reset.start('sami@medinadigital.tn')).toEqual({ ok: true, status: 'code_sent' });
    expect(await flows.reset.verifyCode('731508')).toEqual({ ok: true, status: 'needs_new_password' });
    expect(await flows.reset.newPassword('a-new-password-1')).toEqual({ ok: true, status: 'signed_in' });
    expect(calls).toEqual([
      ['signIn.create', { identifier: 'sami@medinadigital.tn' }],
      ['signIn.resetPasswordEmailCode.sendCode', undefined],
      ['signIn.resetPasswordEmailCode.verifyCode', { code: '731508' }],
      ['signIn.resetPasswordEmailCode.submitPassword', { password: 'a-new-password-1', signOutOfOtherSessions: true }],
      ['signIn.finalize', expect.objectContaining({ navigate: expect.any(Function) })],
    ]);
  });

  it('a reset for an account with the authenticator stops at the code step', async () => {
    const { flows } = futures({ signIn: { 'resetPasswordEmailCode.submitPassword': () => ({ status: 'needs_second_factor' }) } });
    expect(await flows.reset.newPassword('a-new-password-1')).toEqual({ ok: true, status: 'needs_second_factor' });
  });

  it('sign-out is Clerk’s signOut()', async () => {
    const { calls, flows } = futures();
    await flows.signOut();
    expect(calls).toEqual([['clerk.signOut']]);
  });

  it('the state of a sign-up waiting for its code, and nothing otherwise', async () => {
    const { flows, signUpState } = futures();
    expect(await flows.signUp.state()).toBeNull();
    Object.assign(signUpState, { emailAddress: 'lina@tabarka-design.tn', unverifiedFields: ['email_address'], unsafeMetadata: { companyName: 'T' } });
    expect(await flows.signUp.state()).toEqual({ emailAddress: 'lina@tabarka-design.tn', unsafeMetadata: { companyName: 'T' } });
  });
});

describe('flowError', () => {
  it("reads Clerk's error code from an API response error, a Clerk error or anything else", () => {
    expect(flowError(apiError('form_password_incorrect'))).toEqual({ code: 'form_password_incorrect' });
    expect(flowError(Object.assign(new Error('x'), { code: 'captcha_invalid' }))).toEqual({ code: 'captcha_invalid' });
    expect(flowError(new TypeError('Failed to fetch'))).toEqual({ code: 'unknown' });
    expect(flowError(null)).toEqual({ code: 'unknown' });
    const locked = flowError(apiError('user_locked', { lockoutExpiresInSeconds: 1800 }));
    expect(locked.code).toBe('user_locked');
    expect(locked.lockedUntil! - Date.now()).toBeGreaterThan(1_790_000);
  });
});
