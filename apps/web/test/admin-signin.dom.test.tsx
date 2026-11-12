// @vitest-environment jsdom
/**
 * The seller's sign-in screens on Clerk (Plan 3C Task 4; admin-screens.html "signin" and "twofa",
 * clerk-screens.html "confirm"), in a DOM, against a mocked `clerk-flows` and mocked server
 * actions: the log-in with its code step, the authenticator's setup (with "Confirmez votre mot de
 * passe" when the password is more than 10 minutes old), the ten backup codes, and the 12-hour
 * code step. After a failure the focus goes back to the field to fix.
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '@quart/shared';

const h = vi.hoisted(() => {
  const ok = <S extends string>(status: S, extra: object = {}) => Promise.resolve({ ok: true as const, status, ...extra });
  const no = (code: string, extra: object = {}) => Promise.resolve({ ok: false as const, error: { code, ...extra } });
  const flows = {
    mode: 'fake' as const,
    signUp: { state: vi.fn(), start: vi.fn(), resendCode: vi.fn(), verifyCode: vi.fn() },
    signIn: { state: vi.fn(), password: vi.fn(), secondFactor: vi.fn(), resendEmailCode: vi.fn(), restart: vi.fn() },
    reset: { start: vi.fn(), resendCode: vi.fn(), verifyCode: vi.fn(), newPassword: vi.fn() },
    seller: {
      passwordIsStale: vi.fn(),
      confirmPassword: vi.fn(),
      createTotp: vi.fn(),
      enableTotp: vi.fn(),
      createBackupCodes: vi.fn(),
      verify: vi.fn(),
    },
    signOut: vi.fn(),
  };
  return { ok, no, flows, navigate: vi.fn() };
});
vi.mock('@/app/(auth)/clerk-flows', () => ({ useFlows: () => h.flows, useNavigate: () => h.navigate }));

const actions = vi.hoisted(() => ({
  logoutAction: vi.fn(async () => {}),
  cancelChallengeAction: vi.fn(async () => {}),
  signOutAction: vi.fn(async () => {}),
  totpEnabledAction: vi.fn(async () => {}),
}));
vi.mock('@/app/(auth)/actions', () => ({ logoutAction: actions.logoutAction }));
vi.mock('@/app/admin/login/actions', () => ({ cancelChallengeAction: actions.cancelChallengeAction }));
vi.mock('@/app/admin/actions', () => ({ signOutAction: actions.signOutAction }));
vi.mock('@/app/admin/setup/actions', () => ({ totpEnabledAction: actions.totpEnabledAction }));
const qr = vi.hoisted(() => ({ toDataURL: vi.fn<(uri: string, opts?: object) => Promise<string>>(async () => 'data:image/png;base64,QRQR') }));
vi.mock('qrcode', () => ({ default: qr }));
vi.mock('next/image', () => ({
  default: ({ src, alt, width, height }: { src: string; alt: string; width: number; height: number }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} width={width} height={height} />
  ),
}));

import { LogoutButton } from '@/app/(auth)/flow-ui';
import { AdminLoginForm } from '@/app/admin/login/AdminLoginForm';
import { SetupFlow } from '@/app/admin/setup/SetupFlow';
import { VerifyForm } from '@/app/admin/verify/VerifyForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(node));
}
beforeEach(() => {
  vi.clearAllMocks();
  h.flows.signIn.state.mockResolvedValue(null);
  h.flows.seller.passwordIsStale.mockResolvedValue(false);
  h.flows.seller.createTotp.mockImplementation(() =>
    h.ok('created', { secret: 'MZXW6YTBK4HN3LPQWE7VNSA5TGD2RCJF', uri: 'otpauth://totp/Quart:yassine%40quart.app?secret=MZXW6YTBK4HN3LPQWE7VNSA5TGD2RCJF' }),
  );
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))));
const byId = <E extends HTMLElement = HTMLInputElement>(id: string) => document.getElementById(id) as E;
const text = () => document.body.textContent ?? '';
const heading = () => document.querySelector('h1')?.textContent;
const alert = () => document.querySelector('[role=alert]');

function type(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  act(() => {
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
function submit() {
  return act(async () => {
    const button = document.querySelector<HTMLButtonElement>('form button[type=submit]')!;
    button.focus();
    button.click();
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

/* ---------- the log-in ---------- */

describe('the seller log-in', () => {
  async function credentials(email = 'yassine@quart.app', password = 'seller-password-1') {
    type(byId('email'), email);
    type(byId('password'), password);
    await submit();
  }

  it('a wrong password: the address stays, the password is cleared and focused, the error under it', async () => {
    h.flows.signIn.password.mockReturnValue(h.no('form_password_incorrect'));
    mount(<AdminLoginForm locale="fr" />);
    expect(heading()).toBe('Espace vendeur');
    expect(document.activeElement).toBe(byId('email'));
    await credentials('yassine@quart.app', 'wrong-password');
    expect(h.flows.signIn.password).toHaveBeenCalledWith({ emailAddress: 'yassine@quart.app', password: 'wrong-password' });
    const problem = byId<HTMLElement>('login-problem');
    expect(problem.textContent).toBe('E-mail ou mot de passe incorrect.');
    expect(problem.getAttribute('role')).toBe('alert');
    const password = byId('password');
    expect(document.activeElement).toBe(password);
    expect(password.value).toBe('');
    expect(password.getAttribute('aria-invalid')).toBe('true');
    expect(password.getAttribute('aria-describedby')).toContain('login-problem');
    expect(byId('email').value).toBe('yassine@quart.app');
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("Clerk's lockout shows its time with the lock, in the approved sentence", async () => {
    const until = new Date(2026, 10, 12, 14, 47).getTime();
    h.flows.signIn.password.mockReturnValue(h.no('user_locked', { lockedUntil: until }));
    mount(<AdminLoginForm locale="fr" />);
    await credentials();
    const problem = byId<HTMLElement>('login-problem');
    expect(problem.textContent).toBe(t('fr', 'admin.login.locked', { time: '14:47' }));
    expect(problem.querySelector('svg')!.getAttribute('data-icon')).toBe('lock');
  });

  it('"Afficher le mot de passe" shows and hides it, as a toggle', () => {
    mount(<AdminLoginForm locale="fr" />);
    const toggle = document.querySelector<HTMLButtonElement>('button[aria-label="Afficher le mot de passe"]')!;
    const password = byId('password');
    expect(toggle.type).toBe('button');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    act(() => toggle.click());
    expect(password.type).toBe('text');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    act(() => toggle.click());
    expect(password.type).toBe('password');
  });

  it("with the authenticator: the seller's code step, a backup code in its place, then the seller area", async () => {
    h.flows.signIn.password.mockReturnValue(h.ok('needs_second_factor'));
    mount(<AdminLoginForm locale="fr" />);
    await credentials();
    expect(heading()).toBe('Code de vérification');
    expect(text()).toContain("Entrez le code à 6 chiffres de votre application d'authentification pour yassine@quart.app.");
    expect(document.activeElement).toBe(byId('code'));

    h.flows.signIn.secondFactor.mockReturnValueOnce(h.no('form_code_incorrect'));
    type(byId('code'), '193 664');
    await submit();
    expect(h.flows.signIn.secondFactor).toHaveBeenLastCalledWith({ strategy: 'totp', code: '193664' });
    expect(alert()!.textContent).toBe('Code incorrect. Entrez le code affiché en ce moment.');
    expect(byId('code').value).toBe('193 664');
    expect(document.activeElement).toBe(byId('code'));

    await click('Utiliser un code de secours');
    expect(heading()).toBe('Code de secours');
    // the seller's sentence, and no "write to the seller" help line
    expect(text()).toContain(t('fr', 'admin.verify.recoveryLede'));
    expect(document.querySelector('a[href^="mailto:"]')).toBeNull();
    h.flows.signIn.secondFactor.mockReturnValueOnce(h.ok('signed_in'));
    type(byId('code'), 'K7MP-3XQ2');
    await submit();
    expect(h.flows.signIn.secondFactor).toHaveBeenLastCalledWith({ strategy: 'backup_code', code: 'k7mp3xq2' });
    expect(h.navigate).toHaveBeenCalledWith('/admin', { reload: true });
  });

  it('no authenticator yet: signed in with the password, on to the seller area (which sends it to the setup)', async () => {
    h.flows.signIn.password.mockReturnValue(h.ok('signed_in'));
    mount(<AdminLoginForm locale="en" />);
    expect(heading()).toBe('Seller area');
    await credentials();
    expect(h.navigate).toHaveBeenCalledWith('/admin', { reload: true });
  });

  it('a new device Clerk wants to check: the emailed code on the same sheet', async () => {
    h.flows.signIn.password.mockReturnValue(h.ok('needs_client_trust'));
    h.flows.signIn.secondFactor.mockReturnValue(h.ok('signed_in'));
    mount(<AdminLoginForm locale="fr" />);
    await credentials();
    expect(heading()).toBe(t('fr', 'auth.verify.title'));
    type(byId('code'), '318 042');
    await submit();
    expect(h.flows.signIn.secondFactor).toHaveBeenCalledWith({ strategy: 'email_code', code: '318042' });
    expect(h.navigate).toHaveBeenCalledWith('/admin', { reload: true });
  });

  it('"Pas vous ? Recommencer" drops the attempt; back mid-sign-in, the code step again', async () => {
    h.flows.signIn.password.mockReturnValue(h.ok('needs_second_factor'));
    mount(<AdminLoginForm locale="fr" />);
    await credentials();
    await click('Recommencer');
    expect(h.flows.signIn.restart).toHaveBeenCalledOnce();
    expect(heading()).toBe('Espace vendeur');
    expect(byId('email').value).toBe('yassine@quart.app');

    act(() => root!.unmount());
    h.flows.signIn.state.mockResolvedValue({ status: 'needs_second_factor', identifier: 'yassine@quart.app', firstFactor: 'password' });
    mount(<AdminLoginForm locale="fr" />);
    await settle();
    expect(heading()).toBe('Code de vérification');
    expect(text()).toContain('pour yassine@quart.app.');
  });

  it('already signed in to Clerk (as someone else): to the place of that account', async () => {
    h.flows.signIn.password.mockReturnValue(h.no('session_exists'));
    mount(<AdminLoginForm locale="fr" />);
    await credentials();
    expect(h.navigate).toHaveBeenCalledWith('/', { reload: true });
  });
});

/* ---------- the authenticator's setup ---------- */

describe('the setup', () => {
  it('right after sign-in the key comes straight away: the QR from Clerk’s URI, the key in groups of four', async () => {
    mount(<SetupFlow locale="fr" email="yassine@quart.app" />);
    await settle();
    expect(h.flows.seller.confirmPassword).not.toHaveBeenCalled();
    expect(heading()).toBe('Activez la double authentification');
    expect(text()).toContain('Étape 1 sur 2');
    expect(qr.toDataURL).toHaveBeenCalledWith('otpauth://totp/Quart:yassine%40quart.app?secret=MZXW6YTBK4HN3LPQWE7VNSA5TGD2RCJF', expect.anything());
    const img = document.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,QRQR');
    expect(img.getAttribute('alt')).toBe('Code QR à scanner');
    expect([...document.querySelectorAll('#setup-key span')].map((s) => s.textContent)).toEqual([
      'MZXW', '6YTB', 'K4HN', '3LPQ', 'WE7V', 'NSA5', 'TGD2', 'RCJF',
    ]);
    expect(document.querySelector('label[for="setup-code"]')!.textContent).toBe("Entrez le code à 6 chiffres affiché par l'application");
    expect(document.activeElement).toBe(byId('setup-code'));
    // the app's entry is named as Clerk names it: the application ("Quart", shared with customers)
    // and the address, never a seller app
    expect(text()).toMatch(/«\s?Quart\s?» suivi de votre adresse e-mail/);
    expect(text()).not.toMatch(/Quart\s+vendeur/i);
    expect(t('en', 'admin.setup.apps')).toMatch(/"Quart" followed by your email address/);
    expect(t('en', 'admin.setup.apps')).not.toMatch(/seller|vendeur/i);
  });

  it('a password typed more than 10 minutes ago: "Confirmez votre mot de passe" first, a check with no step bar', async () => {
    h.flows.seller.passwordIsStale.mockResolvedValue(true);
    mount(<SetupFlow locale="fr" email="yassine@quart.app" />);
    await settle();
    expect(heading()).toBe('Confirmez votre mot de passe');
    expect(text()).not.toContain('Étape');
    expect(h.flows.seller.createTotp).not.toHaveBeenCalled();
    const email = byId('confirm-email');
    expect(email.value).toBe('yassine@quart.app');
    expect(email.readOnly).toBe(true);
    expect(document.activeElement).toBe(byId('password'));

    // wrong: cleared and focused, as on the sign-in
    h.flows.seller.confirmPassword.mockReturnValueOnce(h.no('form_password_incorrect'));
    type(byId('password'), 'wrong-password');
    await submit();
    expect(h.flows.seller.confirmPassword).toHaveBeenLastCalledWith('wrong-password');
    expect(alert()!.textContent).toBe('Mot de passe incorrect.');
    expect(byId('password').value).toBe('');
    expect(document.activeElement).toBe(byId('password'));

    // right: then the key, from Clerk
    h.flows.seller.confirmPassword.mockReturnValueOnce(h.ok('confirmed'));
    type(byId('password'), 'seller-password-1');
    await submit();
    expect(h.flows.seller.createTotp).toHaveBeenCalledOnce();
    expect(heading()).toBe('Activez la double authentification');
  });

  it("Clerk's lockout on the check: the time, the field and the button locked", async () => {
    h.flows.seller.passwordIsStale.mockResolvedValue(true);
    h.flows.seller.confirmPassword.mockReturnValue(h.no('user_locked', { lockedUntil: new Date(2026, 10, 12, 15, 32).getTime() }));
    mount(<SetupFlow locale="fr" email="yassine@quart.app" />);
    await settle();
    type(byId('password'), 'wrong-password');
    await submit();
    expect(alert()!.textContent).toBe("Trop d'essais. Ce compte est bloqué jusqu'à 15:32.");
    expect(alert()!.querySelector('svg')!.getAttribute('data-icon')).toBe('lock');
    expect(byId('password').readOnly).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
  });

  it('Clerk asks for the password while making the key, or while turning it on: the check, then the same key', async () => {
    h.flows.seller.createTotp.mockReturnValueOnce(h.no('session_reverification_required'));
    mount(<SetupFlow locale="fr" email="yassine@quart.app" />);
    await settle();
    expect(heading()).toBe('Confirmez votre mot de passe');
    h.flows.seller.confirmPassword.mockReturnValue(h.ok('confirmed'));
    type(byId('password'), 'seller-password-1');
    await submit();
    expect(heading()).toBe('Activez la double authentification');
    expect(h.flows.seller.createTotp).toHaveBeenCalledTimes(2);

    // turning it on ten minutes later: the check again, and back to the key already scanned
    h.flows.seller.enableTotp.mockReturnValueOnce(h.no('session_reverification_required'));
    type(byId('setup-code'), '482913');
    await submit();
    expect(heading()).toBe('Confirmez votre mot de passe');
    type(byId('password'), 'seller-password-1');
    await submit();
    expect(heading()).toBe('Activez la double authentification');
    expect(h.flows.seller.createTotp).toHaveBeenCalledTimes(2);
    expect([...document.querySelectorAll('#setup-key span')].map((s) => s.textContent).join('')).toBe('MZXW6YTBK4HN3LPQWE7VNSA5TGD2RCJF');
  });

  it('a wrong code keeps the digits and refocuses; the right one turns it on and shows the ten codes once', async () => {
    mount(<SetupFlow locale="fr" email="yassine@quart.app" />);
    await settle();
    h.flows.seller.enableTotp.mockReturnValueOnce(h.no('form_code_incorrect'));
    type(byId('setup-code'), '000 000');
    await submit();
    expect(h.flows.seller.enableTotp).toHaveBeenLastCalledWith('000000');
    expect(byId<HTMLElement>('setup-problem').textContent).toBe('Code incorrect. Entrez le code affiché en ce moment.');
    expect(byId('setup-code').value).toBe('000 000');
    expect(document.activeElement).toBe(byId('setup-code'));

    const codes = ['k7mp3xq9', '4hdwtn8c', 'rv2e9kfa', 'mz6qp4ht', '8cxnw3jd', 'f5uar7ke', 't9vb2mhs', 'n3gex8wq', 'd6pk5yct', 'w2rfh9na'];
    h.flows.seller.enableTotp.mockReturnValueOnce(h.ok('enabled', { backupCodes: codes }));
    type(byId('setup-code'), '482 913');
    await submit();
    expect(h.flows.seller.enableTotp).toHaveBeenLastCalledWith('482913');
    // the server forgets Clerk's cached "no authenticator", so the seller is let in at once
    expect(actions.totpEnabledAction).toHaveBeenCalled();
    expect(heading()).toBe('Gardez vos codes de secours');
    expect(text()).toContain('Étape 2 sur 2');
    const list = document.querySelector('ul[aria-label="Codes de secours"]')!;
    // drawn in Clerk's format, as Task 1 drew them
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toEqual(codes);
    const onward = [...document.querySelectorAll('a')].find((l) => l.textContent === "J'ai noté mes codes")!;
    expect(onward.getAttribute('href')).toBe('/admin');

    // "Télécharger" saves a .txt with the ten codes and the address
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((b: Blob) => {
      blobs.push(b);
      return 'blob:codes';
    });
    URL.revokeObjectURL = vi.fn();
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toMatch(/^quart-vendeur-\d{4}-\d{2}-\d{2}\.txt$/);
    });
    await click('Télécharger');
    expect(clicked).toHaveBeenCalledOnce();
    const body = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blobs[0]!);
    });
    expect(body).toContain('yassine@quart.app');
    for (const code of codes) expect(body).toContain(code);
    clicked.mockRestore();

    // "Copier": the ten codes, one per line, and "Copié"
    const writeText = vi.fn(async (value: string) => void value);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await click('Copier');
    expect(writeText.mock.calls[0]![0].split(/\r?\n/)).toEqual(codes);
    expect(document.querySelector('[role="status"]')!.textContent).toBe('Copié');
  });

  it("the server's cache hint failing never hides the codes nor leaves the button stuck", async () => {
    mount(<SetupFlow locale="fr" email="yassine@quart.app" />);
    await settle();
    // a wrong code while the server can't be reached: the message, and the button usable again
    actions.totpEnabledAction.mockRejectedValueOnce(new Error('Failed to fetch'));
    h.flows.seller.enableTotp.mockReturnValueOnce(h.no('form_code_incorrect'));
    type(byId('setup-code'), '000 000');
    await submit();
    expect(byId<HTMLElement>('setup-problem').textContent).toBe('Code incorrect. Entrez le code affiché en ce moment.');
    expect(document.querySelector<HTMLButtonElement>('form button[type=submit]')!.disabled).toBe(false);

    // the right one: Clerk has turned the authenticator on and handed over the codes, once
    actions.totpEnabledAction.mockRejectedValueOnce(new Error('Failed to fetch'));
    const codes = ['k7mp3xq9', '4hdwtn8c', 'rv2e9kfa', 'mz6qp4ht', '8cxnw3jd', 'f5uar7ke', 't9vb2mhs', 'n3gex8wq', 'd6pk5yct', 'w2rfh9na'];
    h.flows.seller.enableTotp.mockReturnValueOnce(h.ok('enabled', { backupCodes: codes }));
    type(byId('setup-code'), '482 913');
    await submit();
    expect(heading()).toBe('Gardez vos codes de secours');
    expect([...document.querySelectorAll('ul[aria-label="Codes de secours"] li')].map((li) => li.textContent)).toEqual(codes);
    expect(actions.totpEnabledAction).toHaveBeenCalledTimes(2);
  });

  it('the authenticator on but no backup codes from Clerk: said plainly, with a way to make them', async () => {
    mount(<SetupFlow locale="fr" email="yassine@quart.app" />);
    await settle();
    h.flows.seller.enableTotp.mockReturnValueOnce(h.ok('enabled', { backupCodes: [] }));
    type(byId('setup-code'), '482 913');
    await submit();
    expect(heading()).toBe('Gardez vos codes de secours');
    expect(document.querySelector('ul[aria-label="Codes de secours"]')).toBeNull();
    expect(alert()!.textContent).toBe(t('fr', 'admin.codes.missing'));
    expect(text()).not.toContain("J'ai noté mes codes");
    const later = [...document.querySelectorAll('a')].find((l) => l.textContent === t('fr', 'admin.codes.later'))!;
    expect(later.getAttribute('href')).toBe('/admin');

    // "Réessayer": Clerk makes them now (the authenticator itself stays as it is)
    h.flows.seller.createBackupCodes.mockReturnValueOnce(h.no('unknown'));
    await click(t('fr', 'admin.codes.retry'));
    expect(alert()!.textContent).toBe(t('fr', 'admin.codes.missing'));
    const codes = ['k7mp3xq9', '4hdwtn8c', 'rv2e9kfa', 'mz6qp4ht', '8cxnw3jd', 'f5uar7ke', 't9vb2mhs', 'n3gex8wq', 'd6pk5yct', 'w2rfh9na'];
    h.flows.seller.createBackupCodes.mockReturnValueOnce(h.ok('created', { backupCodes: codes }));
    await click(t('fr', 'admin.codes.retry'));
    expect(h.flows.seller.createBackupCodes).toHaveBeenCalledTimes(2);
    expect(h.flows.seller.enableTotp).toHaveBeenCalledOnce();
    expect([...document.querySelectorAll('ul[aria-label="Codes de secours"] li')].map((li) => li.textContent)).toEqual(codes);
    expect(alert()).toBeNull();
    expect([...document.querySelectorAll('a')].some((l) => l.textContent === "J'ai noté mes codes")).toBe(true);
  });

  it('"Annuler et se déconnecter" signs out of Clerk and goes back to the seller log-in', async () => {
    h.flows.signOut.mockResolvedValue(undefined);
    mount(<SetupFlow locale="fr" email="yassine@quart.app" />);
    await settle();
    await click('Annuler et se déconnecter');
    expect(h.flows.signOut).toHaveBeenCalledOnce();
    expect(h.navigate).toHaveBeenCalledWith('/admin/login', { reload: true });
    expect(actions.cancelChallengeAction).not.toHaveBeenCalled();
  });
});

/* ---------- every 12 hours: the code step ---------- */

describe('the 12-hour code step', () => {
  it('checks the code with Clerk (reverification); a wrong one keeps the digits; the right one opens the seller area', async () => {
    mount(<VerifyForm locale="fr" email="yassine@quart.app" />);
    expect(heading()).toBe('Code de vérification');
    expect(text()).toContain('pour yassine@quart.app.');
    const code = byId('code');
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    expect(code.getAttribute('inputmode')).toBe('numeric');

    h.flows.seller.verify.mockReturnValueOnce(h.no('form_code_incorrect'));
    type(code, '193 664');
    await submit();
    expect(h.flows.seller.verify).toHaveBeenLastCalledWith({ strategy: 'totp', code: '193664' });
    expect(alert()!.textContent).toBe('Code incorrect. Entrez le code affiché en ce moment.');
    expect(byId('code').value).toBe('193 664');
    expect(document.activeElement).toBe(byId('code'));

    await click('Utiliser un code de secours');
    expect(heading()).toBe('Code de secours');
    expect(text()).toContain(t('fr', 'admin.verify.recoveryLede'));
    expect(document.activeElement).toBe(byId('code'));
    h.flows.seller.verify.mockReturnValueOnce(h.ok('verified'));
    type(byId('code'), 'K7MP-3XQ2');
    await submit();
    expect(h.flows.seller.verify).toHaveBeenLastCalledWith({ strategy: 'backup_code', code: 'k7mp3xq2' });
    expect(h.navigate).toHaveBeenCalledWith('/admin', { reload: true });
  });

  it('a lockout locks the field and the button and hides the switch', async () => {
    h.flows.seller.verify.mockReturnValue(h.no('user_locked', { lockedUntil: new Date(2026, 10, 12, 15, 32).getTime() }));
    mount(<VerifyForm locale="en" email="yassine@quart.app" />);
    type(byId('code'), '402 118');
    await submit();
    expect(alert()!.textContent).toBe(t('en', 'auth.code.locked', { time: '15:32' }));
    expect(byId('code').readOnly).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('button[type=submit]')!.disabled).toBe(true);
    expect(text()).not.toContain('Use a backup code');
  });

  it('"Pas vous ? Recommencer" signs out and goes back to the seller log-in', async () => {
    h.flows.signOut.mockResolvedValue(undefined);
    mount(<VerifyForm locale="fr" email="yassine@quart.app" />);
    await click('Recommencer');
    expect(h.flows.signOut).toHaveBeenCalledOnce();
    expect(h.navigate).toHaveBeenCalledWith('/admin/login', { reload: true });
  });
});

/* ---------- signing out of the seller area ---------- */

describe('the seller sign-out', () => {
  it('signs out of Clerk in the browser, then the seller log-in', async () => {
    h.flows.signOut.mockResolvedValue(undefined);
    mount(
      <LogoutButton to="/admin/login" action={actions.signOutAction}>
        Se déconnecter
      </LogoutButton>,
    );
    await click('Se déconnecter');
    expect(h.flows.signOut).toHaveBeenCalledOnce();
    expect(h.navigate).toHaveBeenCalledWith('/admin/login', { reload: true });
    expect(actions.signOutAction).not.toHaveBeenCalled();
  });

  it("when Clerk's sign-out fails in the browser, the server action ends the session instead", async () => {
    h.flows.signOut.mockRejectedValue(new Error('offline'));
    mount(
      <LogoutButton to="/admin/login" action={actions.signOutAction}>
        Se déconnecter
      </LogoutButton>,
    );
    await click('Se déconnecter');
    expect(actions.signOutAction).toHaveBeenCalledOnce();
    // the server's redirect leads on; nothing reloads a page that still has the session
    expect(h.navigate).not.toHaveBeenCalled();
  });
});
