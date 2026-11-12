// @vitest-environment jsdom
/**
 * The sign-in screens on Clerk (Plan 3C Task 3), in a DOM, against a mocked `clerk-flows` (the one
 * module that talks to Clerk) and mocked server actions: what each screen asks Clerk, what it shows
 * for Clerk's answers (in Quart's words), and where it goes next. The server half (the company, the
 * invitation, the routing) is in auth-actions.test.ts; the flows themselves in clerk-flows-live.test.ts
 * and fake-clerk-flows.test.ts.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '@quart/shared';

const h = vi.hoisted(() => {
  const ok = <S extends string>(status: S) => Promise.resolve({ ok: true as const, status });
  const flows = {
    mode: 'fake' as const,
    signUp: { state: vi.fn(), start: vi.fn(), resendCode: vi.fn(), verifyCode: vi.fn() },
    signIn: { state: vi.fn(), password: vi.fn(), secondFactor: vi.fn(), resendEmailCode: vi.fn(), restart: vi.fn() },
    reset: { start: vi.fn(), resendCode: vi.fn(), verifyCode: vi.fn(), newPassword: vi.fn() },
    signOut: vi.fn(),
  };
  return { ok, flows, navigate: vi.fn() };
});
vi.mock('@/app/(auth)/clerk-flows', () => ({ useFlows: () => h.flows, useNavigate: () => h.navigate }));

const actions = vi.hoisted(() => ({
  completeSignupAction: vi.fn(async () => ({})),
  acceptInviteAction: vi.fn(async () => ({})),
  acceptPendingInviteAction: vi.fn(async () => ({})),
  logoutAction: vi.fn(async () => {}),
}));
vi.mock('@/app/(auth)/actions', () => actions);

import { AccountMenu } from '@/app/(app)/AccountMenu';
import { clerkErrorMessage } from '@/app/(auth)/clerk-errors';
import { FinishForm } from '@/app/(auth)/finish/FinishForm';
import { ForgotForm } from '@/app/(auth)/forgot/ForgotForm';
import { InviteAcceptForm, InviteForm } from '@/app/(auth)/invite/[token]/InviteForm';
import { LoginForm } from '@/app/(auth)/login/LoginForm';
import { ResetForm } from '@/app/(auth)/reset/ResetForm';
import { SignupForm } from '@/app/(auth)/signup/SignupForm';
import { VerifyEmailForm } from '@/app/(auth)/verify-email/VerifyEmailForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

/** Lets pending promises, effects and the screens' 0 ms focus timers run. */
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))));

const byId = <E extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as E;
const text = () => document.body.textContent ?? '';
const heading = () => document.querySelector('h1')?.textContent;

/** Types into an input the way a person does (React sees the change). */
function type(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  act(() => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function submit() {
  return act(async () => {
    document.querySelector<HTMLButtonElement>('form button[type=submit]')!.click();
    await new Promise((r) => setTimeout(r, 5));
  });
}

function click(label: string) {
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
  if (!button) throw new Error(`no button "${label}"`);
  return act(async () => {
    button.click();
    await new Promise((r) => setTimeout(r, 5));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.flows.signIn.state.mockResolvedValue(null);
  h.flows.signUp.state.mockResolvedValue(null);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

/* ---------- sign-up ---------- */

describe('sign-up', () => {
  const META = { companyName: 'Tabarka Design', ownerName: 'Lina Trabelsi', timezone: 'Africa/Tunis', locale: 'fr' };

  function fillSignup(over: Record<string, string> = {}) {
    const values = { companyName: 'Tabarka Design', ownerName: 'Lina Trabelsi', email: 'lina@tabarka-design.tn', password: 'long-enough-1', ...over };
    for (const [id, v] of Object.entries(values)) type(byId(id), v);
    const zone = byId<HTMLSelectElement>('timezone');
    zone.value = 'Africa/Tunis';
    act(() => {
      zone.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }

  it('sign-up: form → email code → verified → company created once (twice-submitted is idempotent)', async () => {
    // the form: Clerk gets the email and password, Quart's fields ride in unsafeMetadata
    h.flows.signUp.start.mockReturnValue(h.ok('code_sent'));
    mount(<SignupForm locale="fr" nowIso="2026-11-12T13:32:00.000Z" />);
    fillSignup();
    await submit();
    expect(h.flows.signUp.start).toHaveBeenCalledWith({
      emailAddress: 'lina@tabarka-design.tn',
      password: 'long-enough-1',
      unsafeMetadata: META,
    });
    expect(h.navigate).toHaveBeenCalledWith('/verify-email');
    act(() => root!.unmount());

    // the code: wrong first (the digits stay, the focus comes back), then right
    h.flows.signUp.state.mockResolvedValue({ emailAddress: 'lina@tabarka-design.tn', unsafeMetadata: META });
    h.flows.signUp.verifyCode
      .mockResolvedValueOnce({ ok: false, error: { code: 'form_code_incorrect' } })
      .mockImplementation(() => new Promise((r) => setTimeout(() => r({ ok: true, status: 'signed_in' }), 20)));
    mount(<VerifyEmailForm locale="fr" />);
    await settle();
    expect(heading()).toBe('Vérifiez votre e-mail');
    expect(text()).toContain('Un code à 6 chiffres a été envoyé à lina@tabarka-design.tn. Il est valable 10 minutes.');
    expect(document.querySelector('button[type=submit]')!.textContent).toBe("Vérifier et commencer l'essai");
    type(byId('code'), '318 042');
    await submit();
    expect(h.flows.signUp.verifyCode).toHaveBeenLastCalledWith('318042');
    expect(document.querySelector('[role=alert]')!.textContent).toBe(t('fr', 'auth.verify.wrong'));
    expect(byId('code').value).toBe('318 042');
    expect(document.activeElement).toBe(byId('code'));
    expect(byId('code').getAttribute('aria-describedby')).toBe('code-note');

    type(byId('code'), '318 024');
    // two clicks: the second finds the button already busy
    await act(async () => {
      const button = document.querySelector<HTMLButtonElement>('button[type=submit]')!;
      button.click();
      await Promise.resolve();
      button.click();
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(h.flows.signUp.verifyCode).toHaveBeenCalledTimes(2);
    // the company, once, from what the sign-up form kept (never an email: the server takes Clerk's)
    expect(actions.completeSignupAction).toHaveBeenCalledTimes(1);
    const form = (actions.completeSignupAction.mock.calls[0] as unknown as [unknown, FormData])[1];
    expect(Object.fromEntries(form)).toEqual(META);
  });

  it('checks the company fields itself, and puts Clerk’s refusals under their field', async () => {
    h.flows.signUp.start.mockResolvedValue({ ok: false, error: { code: 'form_identifier_exists' } });
    mount(<SignupForm locale="en" nowIso="2026-11-12T13:32:00.000Z" />);
    fillSignup({ companyName: '  ' });
    await submit();
    expect(h.flows.signUp.start).not.toHaveBeenCalled();
    expect(byId('companyName-error').textContent).toBe(t('en', 'auth.error.companyName'));
    expect(document.activeElement).toBe(byId('companyName'));

    fillSignup({ password: 'short' });
    await submit();
    expect(byId('password-error').textContent).toBe(t('en', 'auth.error.password'));

    fillSignup();
    await submit();
    expect(byId('email-error').textContent).toBe(t('en', 'auth.error.emailTaken'));
    expect(h.navigate).not.toHaveBeenCalled();

    h.flows.signUp.start.mockResolvedValue({ ok: false, error: { code: 'captcha_invalid' } });
    fillSignup();
    await submit();
    // the bot check's failure is a Quart sentence above the button, like every form error
    expect(document.querySelector('[role=alert]')!.textContent).toBe(t('en', 'auth.captcha.failed'));
  });

  it("“Modifier l'e-mail” comes back to the form with everything kept but the password", async () => {
    h.flows.signUp.state.mockResolvedValue({ emailAddress: 'lina@tabarka-design.tn', unsafeMetadata: { ...META, locale: 'en' } });
    mount(<SignupForm locale="fr" nowIso="2026-11-12T13:32:00.000Z" edit />);
    await settle();
    expect(byId('companyName').value).toBe('Tabarka Design');
    expect(byId('ownerName').value).toBe('Lina Trabelsi');
    expect(byId('email').value).toBe('lina@tabarka-design.tn');
    expect(byId('password').value).toBe('');
    expect(byId<HTMLSelectElement>('timezone').value).toBe('Africa/Tunis');
    expect(document.querySelector<HTMLInputElement>('input[name=locale][value=en]')!.checked).toBe(true);
  });

  it('the bot-check slot sits under the submit button of the sign-up forms only', async () => {
    mount(<SignupForm locale="fr" nowIso="2026-11-12T13:32:00.000Z" />);
    let slot = byId<HTMLDivElement>('clerk-captcha');
    expect(slot.previousElementSibling?.getAttribute('type')).toBe('submit');
    expect(slot.childElementCount).toBe(0);
    act(() => root!.unmount());
    mount(<InviteForm locale="fr" company="Medina Digital" token="tok" email="rami.saidi@medinadigital.tn" />);
    slot = byId<HTMLDivElement>('clerk-captcha');
    expect(slot.previousElementSibling?.getAttribute('type')).toBe('submit');
    for (const screen of [<LoginForm key="l" locale="fr" />, <ForgotForm key="f" locale="fr" />, <ResetForm key="r" locale="fr" />]) {
      act(() => root!.unmount());
      mount(screen);
      expect(document.getElementById('clerk-captcha')).toBeNull();
    }
  });

  it('resend: locked a minute with a countdown, then a new code and a neutral note with the time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'Date'] });
    vi.setSystemTime(new Date(2026, 10, 12, 14, 36, 0));
    h.flows.signUp.state.mockResolvedValue({ emailAddress: 'lina@tabarka-design.tn', unsafeMetadata: META });
    h.flows.signUp.resendCode.mockReturnValue(h.ok('code_sent'));
    mount(<VerifyEmailForm locale="fr" />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(18_000)));
    const resend = [...document.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Renvoyer'))!;
    expect(resend.textContent).toBe('Renvoyer le code dans 0:42');
    expect(resend.getAttribute('aria-disabled')).toBe('true');
    await act(async () => resend.click());
    expect(h.flows.signUp.resendCode).not.toHaveBeenCalled();
    await act(async () => void (await vi.advanceTimersByTimeAsync(42_000)));
    expect(resend.textContent).toBe('Renvoyer le code');
    expect(resend.getAttribute('aria-disabled')).toBeNull();
    await act(async () => {
      resend.click();
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(h.flows.signUp.resendCode).toHaveBeenCalledOnce();
    const note = document.querySelector('[role=status]')!;
    expect(note.textContent).toBe('Nouveau code envoyé à 14:37. Seul ce dernier fonctionne.');
    expect(resend.textContent).toBe('Renvoyer le code dans 1:00');
  });

  it('with no sign-up in progress, /verify-email goes back to the form', async () => {
    mount(<VerifyEmailForm locale="fr" />);
    await settle();
    expect(h.navigate).toHaveBeenCalledWith('/signup');
  });
});

/* ---------- invitation ---------- */

describe('invitation', () => {
  it('signs up for the invited address only, then “Vérifier et rejoindre”, then joins', async () => {
    h.flows.signUp.start.mockReturnValue(h.ok('code_sent'));
    mount(<InviteForm locale="fr" company="Medina Digital" token="tok_123" email="rami.saidi@medinadigital.tn" />);
    // no email field: the address is the invitation's
    expect(document.querySelector('input[type=email]')).toBeNull();
    type(byId('name'), ' Rami Saidi ');
    type(byId('password'), 'long-enough-1');
    await submit();
    expect(h.flows.signUp.start).toHaveBeenCalledWith({
      emailAddress: 'rami.saidi@medinadigital.tn',
      password: 'long-enough-1',
      unsafeMetadata: { ownerName: 'Rami Saidi', locale: 'fr' },
    });
    expect(h.navigate).toHaveBeenCalledWith('/verify-email?invite=tok_123');
    act(() => root!.unmount());

    h.flows.signUp.state.mockResolvedValue({ emailAddress: 'rami.saidi@medinadigital.tn', unsafeMetadata: { ownerName: 'Rami Saidi', locale: 'en' } });
    h.flows.signUp.verifyCode.mockReturnValue(h.ok('signed_in'));
    mount(<VerifyEmailForm locale="en" invite={{ token: 'tok_123', company: 'Medina Digital', email: 'rami.saidi@medinadigital.tn' }} />);
    await settle();
    expect(heading()).toBe('Check your email');
    expect(document.querySelector('button[type=submit]')!.textContent).toBe('Verify and join Medina Digital');
    // the address is fixed: no "Change the email"
    expect(text()).not.toContain('Change the email');
    expect(text()).toContain('Nothing yet? Check your spam folder.');
    type(byId('code'), '550917');
    await submit();
    await settle();
    expect(actions.acceptInviteAction).toHaveBeenCalledOnce();
    const [token, , form] = actions.acceptInviteAction.mock.calls[0] as unknown as [string, unknown, FormData];
    expect(token).toBe('tok_123');
    expect(Object.fromEntries(form)).toEqual({ name: 'Rami Saidi' });
    expect(actions.completeSignupAction).not.toHaveBeenCalled();
  });

  it('an address Clerk already has: said above the button (log in instead)', async () => {
    h.flows.signUp.start.mockResolvedValue({ ok: false, error: { code: 'form_identifier_exists' } });
    mount(<InviteForm locale="fr" company="Medina Digital" token="tok" email="rami.saidi@medinadigital.tn" />);
    type(byId('name'), 'Rami Saidi');
    type(byId('password'), 'long-enough-1');
    await submit();
    expect(document.querySelector('[role=alert]')!.textContent).toBe(t('fr', 'auth.error.emailTaken'));
  });
});

/* ---------- log-in and the code step ---------- */

describe('log-in', () => {
  async function toCodeStep() {
    h.flows.signIn.password.mockReturnValue(h.ok('needs_second_factor'));
    mount(<LoginForm locale="fr" contact="contact@quart.app" />);
    type(byId('email'), 'camille@carthagestudio.tn');
    type(byId('password'), 'right-password');
    await submit();
  }

  it('sign-in with a second factor shows the code step; a backup code works', async () => {
    await toCodeStep();
    expect(h.flows.signIn.password).toHaveBeenCalledWith({ emailAddress: 'camille@carthagestudio.tn', password: 'right-password' });
    expect(heading()).toBe('Code de vérification');
    expect(text()).toContain("Entrez le code à 6 chiffres de votre application d'authentification pour camille@carthagestudio.tn.");
    expect(document.activeElement).toBe(byId('code'));
    expect(h.navigate).not.toHaveBeenCalled();

    // a wrong authenticator code: the approved sentence, the digits stay, the focus comes back
    h.flows.signIn.secondFactor.mockResolvedValueOnce({ ok: false, error: { code: 'form_code_incorrect' } });
    type(byId('code'), '193 664');
    await submit();
    expect(h.flows.signIn.secondFactor).toHaveBeenLastCalledWith({ strategy: 'totp', code: '193664' });
    expect(document.querySelector('[role=alert]')!.textContent).toBe(t('fr', 'admin.verify.wrong'));
    expect(byId('code').value).toBe('193 664');
    expect(document.activeElement).toBe(byId('code'));

    // "Utiliser un code de secours": same place, the help line
    await click('Utiliser un code de secours');
    expect(heading()).toBe('Code de secours');
    expect(text()).toContain("Entrez l'un de vos codes de secours. Chacun ne sert qu'une fois.");
    expect(document.querySelector('a[href="mailto:contact@quart.app"]')).not.toBeNull();
    expect(document.querySelector('[role=alert]')).toBeNull();
    h.flows.signIn.secondFactor.mockResolvedValueOnce({ ok: false, error: { code: 'form_code_incorrect' } });
    type(byId('code'), '4hdwtn8c');
    await submit();
    expect(document.querySelector('[role=alert]')!.textContent).toBe(t('fr', 'admin.verify.wrongRecovery'));
    // Clerk's format, typed with a dash and capitals
    h.flows.signIn.secondFactor.mockReturnValueOnce(h.ok('signed_in'));
    type(byId('code'), 'K7MP-3XQ2');
    await submit();
    expect(h.flows.signIn.secondFactor).toHaveBeenLastCalledWith({ strategy: 'backup_code', code: 'k7mp3xq2' });
    expect(h.navigate).toHaveBeenCalledWith('/', { reload: true });
  });

  it('a lockout locks the field and the button, with the time, and hides the switch', async () => {
    await toCodeStep();
    const until = new Date(2026, 10, 12, 15, 32).getTime();
    h.flows.signIn.secondFactor.mockResolvedValueOnce({ ok: false, error: { code: 'user_locked', lockedUntil: until } });
    type(byId('code'), '402 118');
    await submit();
    expect(document.querySelector('[role=alert]')!.textContent).toBe(
      "Trop d'essais. La connexion à ce compte est bloquée jusqu'à 15:32.",
    );
    expect(byId('code').readOnly).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    expect(text()).not.toContain('Utiliser un code de secours');
  });

  it('“Pas vous ? Recommencer” drops the attempt and goes back to the email and password', async () => {
    await toCodeStep();
    await click('Recommencer');
    expect(h.flows.signIn.restart).toHaveBeenCalledOnce();
    expect(heading()).toBe('Connexion');
    expect(byId('email').value).toBe('camille@carthagestudio.tn');
  });

  it('after a failed log-in, the cleared password has the focus; Clerk’s words become Quart’s', async () => {
    h.flows.signIn.password.mockResolvedValue({ ok: false, error: { code: 'form_password_incorrect' } });
    mount(<LoginForm locale="fr" />);
    expect(document.activeElement).toBe(byId('email'));
    type(byId('email'), 'owner@demo.quart');
    type(byId('password'), 'wrong-password');
    await submit();
    expect(byId('password-error').textContent).toBe('E-mail ou mot de passe incorrect.');
    expect(document.activeElement).toBe(byId('password'));
    expect(byId('password').value).toBe('');
    expect(byId('email').value).toBe('owner@demo.quart');
  });

  it("“Mot de passe oublié ?” sits on the password label's line and carries the typed email", async () => {
    mount(<LoginForm locale="fr" />);
    type(byId('email'), 'sami@medinadigital.tn');
    const link = document.querySelector<HTMLAnchorElement>('a[href^="/forgot"]')!;
    expect(link.textContent).toBe(t('fr', 'auth.login.forgot'));
    expect(link.getAttribute('href')).toBe('/forgot?email=sami%40medinadigital.tn');
    // in the password's row, right after the field
    expect(link.parentElement!.contains(byId('password'))).toBe(true);
  });

  it('back on the log-in in the middle of a sign-in that needs its code: the code step', async () => {
    h.flows.signIn.state.mockResolvedValue({ status: 'needs_second_factor', identifier: 'sami@medinadigital.tn', firstFactor: 'password' });
    mount(<LoginForm locale="en" />);
    await settle();
    expect(heading()).toBe('Verification code');
  });
});

/* ---------- forgot and reset ---------- */

describe('forgot and reset', () => {
  it('forgot → code → new password signs in', async () => {
    // the address comes over from the log-in; an unknown one is named plainly
    h.flows.reset.start.mockResolvedValueOnce({ ok: false, error: { code: 'form_identifier_not_found' } });
    mount(<ForgotForm locale="fr" initialEmail="sami@medina-digital.tn" />);
    expect(byId('email').value).toBe('sami@medina-digital.tn');
    await submit();
    expect(byId('email-error').textContent).toBe(t('fr', 'auth.forgot.unknown'));
    expect(h.navigate).not.toHaveBeenCalled();
    h.flows.reset.start.mockReturnValueOnce(h.ok('code_sent'));
    type(byId('email'), 'sami@medinadigital.tn');
    await submit();
    expect(h.flows.reset.start).toHaveBeenLastCalledWith('sami@medinadigital.tn');
    expect(h.navigate).toHaveBeenCalledWith('/reset');
    act(() => root!.unmount());
    h.navigate.mockClear();

    // the code and the new password on one sheet
    h.flows.signIn.state.mockResolvedValue({ status: 'needs_first_factor', identifier: 'sami@medinadigital.tn', firstFactor: 'reset_password_email_code' });
    mount(<ResetForm locale="fr" />);
    await settle();
    expect(heading()).toBe('Nouveau mot de passe');
    expect(text()).toContain('Entrez le code envoyé à sami@medinadigital.tn, puis choisissez un nouveau mot de passe.');
    expect(text()).toContain('Les autres sessions web de ce compte seront fermées.');

    // a wrong code: under the code, which gets the focus; the password stays
    h.flows.reset.verifyCode.mockResolvedValueOnce({ ok: false, error: { code: 'form_code_incorrect' } });
    type(byId('code'), '731 580');
    type(byId('password'), 'a-new-password-1');
    await submit();
    expect(byId('code-error').textContent).toBe(t('fr', 'auth.verify.wrong'));
    expect(document.activeElement).toBe(byId('code'));
    expect(byId('password').value).toBe('a-new-password-1');
    expect(h.flows.reset.newPassword).not.toHaveBeenCalled();

    // the code accepted, the password found in a breach: the code locks with "Vérifié"
    h.flows.reset.verifyCode.mockReturnValueOnce(h.ok('needs_new_password'));
    h.flows.reset.newPassword.mockResolvedValueOnce({ ok: false, error: { code: 'form_password_pwned' } });
    type(byId('code'), '731 508');
    type(byId('password'), 'password1234');
    await submit();
    expect(h.flows.reset.verifyCode).toHaveBeenLastCalledWith('731508');
    expect(byId('code').readOnly).toBe(true);
    expect(byId('code').closest('div')!.textContent).toContain('Vérifié');
    expect(byId('password-error').textContent).toBe(t('fr', 'auth.reset.pwned'));
    expect(byId('password').value).toBe('');
    expect(document.activeElement).toBe(byId('password'));
    // no resend once the code is in
    expect(text()).not.toContain('Renvoyer le code');

    // a good password: saved, signed in (the code isn't checked twice)
    h.flows.reset.newPassword.mockReturnValueOnce(h.ok('signed_in'));
    type(byId('password'), 'a-better-password-2');
    await submit();
    expect(h.flows.reset.verifyCode).toHaveBeenCalledTimes(2);
    expect(h.flows.reset.newPassword).toHaveBeenLastCalledWith('a-better-password-2');
    expect(h.navigate).toHaveBeenCalledWith('/', { reload: true });
  });

  it('a reset that needs the second factor goes on to the log-in’s code step', async () => {
    h.flows.signIn.state.mockResolvedValue({ status: 'needs_new_password', identifier: 'camille@carthagestudio.tn', firstFactor: 'reset_password_email_code' });
    h.flows.reset.newPassword.mockReturnValue(h.ok('needs_second_factor'));
    mount(<ResetForm locale="en" />);
    await settle();
    expect(byId('code').readOnly).toBe(true);
    type(byId('password'), 'a-new-password-1');
    await submit();
    expect(h.flows.reset.verifyCode).not.toHaveBeenCalled();
    expect(h.navigate).toHaveBeenCalledWith('/login', { reload: false });
  });

  it('with no reset in progress, /reset goes back to “Mot de passe oublié”', async () => {
    mount(<ResetForm locale="fr" />);
    await settle();
    expect(h.navigate).toHaveBeenCalledWith('/forgot');
  });
});

/* ---------- finishing a company ---------- */

describe('Terminer la création de votre entreprise', () => {
  it('shows the verified address read-only, and the sign-up’s draft, its time zone said to come from it', async () => {
    mount(
      <FinishForm
        locale="fr"
        email="youssef@kelibia-nautique.tn"
        draft={{ companyName: 'Kélibia Nautique', ownerName: 'Youssef Hamdi', timezone: 'Europe/Paris', locale: 'en' }}
        nowIso="2026-11-12T13:32:00.000Z"
      />,
    );
    await settle();
    expect(byId('email').readOnly).toBe(true);
    expect(byId('email').value).toBe('youssef@kelibia-nautique.tn');
    expect(byId('email').closest('div')!.textContent).toContain('Vérifié');
    expect(byId('companyName').value).toBe('Kélibia Nautique');
    expect(byId('ownerName').value).toBe('Youssef Hamdi');
    expect(byId<HTMLSelectElement>('timezone').value).toBe('Europe/Paris');
    expect(byId('timezone-hint').textContent).toMatch(/^Repris de votre inscription\u00a0: il est \d\d:\d\d à Paris\.$/);
    expect(document.querySelector<HTMLInputElement>('input[name=locale][value=en]')!.checked).toBe(true);
    expect(document.querySelector('input[type=password]')).toBeNull();
    expect(document.querySelector('button[type=submit]')!.textContent).toBe("Commencer l'essai gratuit");
  });

  it('a refused submit puts the focus back in the field it was about', async () => {
    actions.completeSignupAction.mockResolvedValueOnce({
      error: t('fr', 'auth.error.companyName'),
      field: 'companyName',
      values: { companyName: '', ownerName: 'Youssef Hamdi' },
    } as never);
    mount(<FinishForm locale="fr" email="youssef@kelibia-nautique.tn" draft={null} nowIso="2026-11-12T13:32:00.000Z" />);
    await settle();
    await submit();
    expect(byId('companyName-error').textContent).toBe(t('fr', 'auth.error.companyName'));
    expect(document.activeElement).toBe(byId('companyName'));
  });
});

describe('accepting a pending invitation, signed in', () => {
  it('a refused name puts the focus back in it', async () => {
    const accept = vi.fn(async () => ({ error: t('fr', 'auth.error.name'), field: 'name' as const, values: { name: '' } }));
    mount(<InviteAcceptForm locale="fr" company="Medina Digital" name="" action={accept} />);
    await submit();
    expect(accept).toHaveBeenCalledOnce();
    expect(byId('name-error').textContent).toBe(t('fr', 'auth.error.name'));
    expect(document.activeElement).toBe(byId('name'));
  });
});

/* ---------- sign-out ---------- */

describe('sign-out', () => {
  it('sign-out ends the Clerk session', async () => {
    h.flows.signOut.mockResolvedValue(undefined);
    mount(<AccountMenu initials="SF" name="Sami Ferchichi" company="Medina Digital" label="Votre compte" logout="Se déconnecter" />);
    document.querySelector('details')!.open = true;
    await click('Se déconnecter');
    // through Clerk in the browser (its cookie ends at once), then a fresh log-in page
    expect(h.flows.signOut).toHaveBeenCalledOnce();
    expect(h.navigate).toHaveBeenCalledWith('/login', { reload: true });
    // the no-JS fallback (the server action) isn't used when JS runs
    expect(actions.logoutAction).not.toHaveBeenCalled();
  });

  it("a failed Clerk sign-out (offline) falls back to the server action, never a silent bounce", async () => {
    h.flows.signOut.mockRejectedValue(new Error('Failed to fetch'));
    mount(<AccountMenu initials="SF" name="Sami Ferchichi" company="Medina Digital" label="Votre compte" logout="Se déconnecter" />);
    document.querySelector('details')!.open = true;
    await click('Se déconnecter');
    // the server ends the session on Clerk's side and redirects to the log-in itself
    expect(actions.logoutAction).toHaveBeenCalledOnce();
    // no reload of /login, which would send the still-signed-in person back to Today
    expect(h.navigate).not.toHaveBeenCalled();
  });
});

/* ---------- Clerk's words, Quart's sentences ---------- */

describe('error copy', () => {
  it('maps Clerk error codes to Quart keys, in FR and EN', () => {
    const cases: Array<[string, Parameters<typeof clerkErrorMessage>[1], string, string | undefined]> = [
      ['form_password_incorrect', 'signIn', 'auth.invalid', 'password'],
      ['form_identifier_not_found', 'signIn', 'auth.invalid', 'password'],
      ['form_identifier_not_found', 'forgot', 'auth.forgot.unknown', 'email'],
      ['form_password_pwned', 'signIn', 'auth.login.pwned', 'password'],
      ['form_password_pwned', 'resetPassword', 'auth.reset.pwned', 'password'],
      ['form_password_length_too_short', 'signUp', 'auth.error.password', 'password'],
      ['form_identifier_exists', 'signUp', 'auth.error.emailTaken', 'email'],
      ['form_param_format_invalid', 'signUp', 'auth.error.email', 'email'],
      ['form_code_incorrect', 'emailCode', 'auth.verify.wrong', 'code'],
      ['form_code_incorrect', 'resetCode', 'auth.verify.wrong', 'code'],
      ['verification_expired', 'emailCode', 'auth.verify.expired', 'code'],
      ['verification_failed', 'emailCode', 'auth.verify.tooMany', 'code'],
      ['form_code_incorrect', 'totp', 'admin.verify.wrong', 'code'],
      ['form_code_incorrect', 'backupCode', 'admin.verify.wrongRecovery', 'code'],
      // the seller's screens
      ['form_password_incorrect', 'sellerSignIn', 'auth.invalid', 'password'],
      ['form_identifier_not_found', 'sellerSignIn', 'auth.invalid', 'password'],
      ['form_password_incorrect', 'confirmPassword', 'admin.confirm.wrong', 'password'],
      ['form_code_incorrect', 'setupCode', 'admin.verify.wrong', 'code'],
      ['captcha_invalid', 'signUp', 'auth.captcha.failed', undefined],
      ['captcha_unavailable', 'signUp', 'auth.captcha.blocked', undefined],
      ['user_deactivated', 'signIn', 'auth.deactivated', undefined],
      ['something_new', 'signIn', 'auth.generic', undefined],
    ];
    for (const locale of ['fr', 'en'] as const) {
      for (const [code, screen, key, field] of cases) {
        const shown = clerkErrorMessage({ code }, screen, locale);
        expect(shown.message, `${code} on ${screen}`).toBe(t(locale, key as Parameters<typeof t>[1]));
        expect(shown.field, `${code} on ${screen}`).toBe(field);
      }
    }
    expect(clerkErrorMessage({ code: 'user_locked' }, 'signIn', 'en')).toEqual({
      message: t('en', 'auth.code.lockedLater'),
      locked: true,
    });
    // Clerk's lockout in each seller sheet's own approved sentence
    const until = new Date(2026, 10, 12, 15, 32).getTime();
    expect(clerkErrorMessage({ code: 'user_locked', lockedUntil: until }, 'sellerSignIn', 'fr')).toEqual({
      message: t('fr', 'admin.login.locked', { time: '15:32' }),
      locked: true,
    });
    expect(clerkErrorMessage({ code: 'user_locked', lockedUntil: until }, 'confirmPassword', 'en')).toEqual({
      message: t('en', 'admin.confirm.locked', { time: '15:32' }),
      locked: true,
    });
  });
});

/* ---------- no prebuilt Clerk UI ---------- */

describe('Quart’s own screens', () => {
  const SRC = join(process.cwd(), 'src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : [];
    });

  it('no page uses a Clerk prebuilt component', () => {
    const PREBUILT = /<(SignIn|SignUp|UserButton|UserProfile|UserAvatar|OrganizationSwitcher|OrganizationProfile|OrganizationList|CreateOrganization|GoogleOneTap|Waitlist|PricingTable|TaskSetupMFA|TaskResetPassword|SignInButton|SignUpButton|SignOutButton)[\s/>]/;
    // what Quart takes from Clerk: hooks, the provider, the server API and webhooks; never /legacy
    const ALLOWED_CLIENT = new Set(['useSignIn', 'useSignUp', 'useClerk', 'ClerkProvider']);
    const found: string[] = [];
    let clerkImports = 0;
    for (const file of files(SRC)) {
      const code = readFileSync(file, 'utf8');
      const rel = relative(SRC, file).replaceAll('\\', '/');
      if (PREBUILT.test(code)) found.push(`${rel}: a prebuilt component`);
      for (const [, names = '', spec = ''] of code.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"](@clerk\/[^'"]+)['"]/g)) {
        clerkImports++;
        if (/legacy/.test(spec)) found.push(`${rel}: ${spec}`);
        if (spec === '@clerk/nextjs') {
          for (const name of names.split(',').map((n) => n.trim().replace(/^type\s+/, '')).filter(Boolean)) {
            if (!ALLOWED_CLIENT.has(name)) found.push(`${rel}: ${name} from ${spec}`);
          }
        } else if (!['@clerk/nextjs/server', '@clerk/nextjs/webhooks'].includes(spec)) {
          found.push(`${rel}: ${spec}`);
        }
      }
      for (const [, spec = ''] of code.matchAll(/import\(\s*['"](@clerk\/[^'"]+)['"]\s*\)/g)) {
        clerkImports++;
        if (/legacy/.test(spec) || !['@clerk/nextjs', '@clerk/nextjs/server', '@clerk/nextjs/webhooks'].includes(spec)) found.push(`${rel}: ${spec}`);
      }
    }
    expect(found).toEqual([]);
    // the scan does see Clerk where it is used (the flows, the layout, the proxy, the live seam)
    expect(clerkImports).toBeGreaterThanOrEqual(4);
    // and it would catch one
    expect(PREBUILT.test('<SignIn routing="hash" />')).toBe(true);
    expect(PREBUILT.test('<UserButton/>')).toBe(true);
    expect(PREBUILT.test('<SignupForm locale="fr" />')).toBe(false);
  });
});
