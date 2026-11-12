// @vitest-environment jsdom
/**
 * The seller's sign-in forms in a DOM (jsdom): after a failure the focus goes back to the field
 * to fix (the cleared password, or the code with its digits kept), the backup-code switch swaps
 * the field in place, and the recovery codes show once as a list with "Télécharger" and the way on.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const actions = vi.hoisted(() => ({
  adminLoginAction: vi.fn(async (_prev: unknown, form: FormData) => ({
    error: 'E-mail ou mot de passe incorrect.',
    values: { email: String(form.get('email') ?? '') },
  })),
  cancelChallengeAction: vi.fn(async () => {}),
  confirmSetupAction: vi.fn(async () => ({
    codes: ['k7mp-3xq9', '4hdw-tn8c', 'rv2e-9kfa', 'mz6q-p4ht', '8cxn-w3jd', 'f5ua-r7ke', 't9vb-2mhs', 'n3ge-x8wq', 'd6pk-5yct', 'w2rf-h9na'],
    email: 'yassine@quart.app',
    issuedAt: '2026-11-12T13:32:00.000Z',
  })),
  verifyAction: vi.fn(async (_prev: unknown, form: FormData) => ({
    error: 'Code incorrect. Entrez le code affiché en ce moment.',
    mode: form.get('method') as 'totp' | 'recovery',
    values: { code: String(form.get('code') ?? '') },
  })),
}));
vi.mock('@/app/admin/login/actions', () => ({
  adminLoginAction: actions.adminLoginAction,
  cancelChallengeAction: actions.cancelChallengeAction,
}));
vi.mock('@/app/admin/setup/actions', () => ({ confirmSetupAction: actions.confirmSetupAction }));
vi.mock('@/app/admin/verify/actions', () => ({ verifyAction: actions.verifyAction }));
const router = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next/image', () => ({
  default: ({ src, alt, width, height }: { src: string; alt: string; width: number; height: number }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} width={width} height={height} />
  ),
}));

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
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

const byId = (id: string) => document.getElementById(id)!;
const submit = () => document.querySelector<HTMLButtonElement>('form button[type=submit]')!;
async function click(button: HTMLButtonElement) {
  await act(async () => {
    button.focus();
    button.click();
  });
}

describe('the seller login', () => {
  it('after a failed sign-in from a click, focus is in the cleared password field, under which the error shows', async () => {
    mount(<AdminLoginForm locale="fr" />);
    expect(document.activeElement).toBe(byId('email'));
    const email = byId('email') as HTMLInputElement;
    const password = byId('password') as HTMLInputElement;
    email.value = 'yassine@quart.app';
    password.value = 'wrong-password';
    await click(submit());

    expect(actions.adminLoginAction).toHaveBeenCalledOnce();
    const problem = byId('login-problem');
    expect(problem.textContent).toBe('E-mail ou mot de passe incorrect.');
    expect(problem.getAttribute('role')).toBe('alert');
    expect(document.activeElement).toBe(password);
    expect(password.value).toBe('');
    expect(password.getAttribute('aria-invalid')).toBe('true');
    expect(password.getAttribute('aria-describedby')).toContain('login-problem');
    expect(email.value).toBe('yassine@quart.app');
  });

  it('a lock shows its time with the lock icon', async () => {
    actions.adminLoginAction.mockResolvedValueOnce({
      error: "Trop d'essais pour cette adresse. La connexion est bloquée jusqu'à 14:47.",
      values: { email: 'sonia@quart.app' },
      ...{ locked: true },
    });
    mount(<AdminLoginForm locale="fr" />);
    await click(submit());
    const problem = byId('login-problem');
    expect(problem.textContent).toContain("bloquée jusqu'à 14:47");
    expect(problem.querySelector('svg')!.getAttribute('data-icon')).toBe('lock');
  });

  it('"Afficher le mot de passe" shows and hides it, as a toggle', () => {
    mount(<AdminLoginForm locale="fr" />);
    const toggle = document.querySelector<HTMLButtonElement>('button[aria-label="Afficher le mot de passe"]')!;
    const password = byId('password') as HTMLInputElement;
    expect(toggle.type).toBe('button');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    act(() => toggle.click());
    expect(password.type).toBe('text');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    act(() => toggle.click());
    expect(password.type).toBe('password');
  });
});

describe('the code step', () => {
  it('a wrong code keeps the digits, says so and refocuses the field', async () => {
    mount(<VerifyForm locale="fr" email="yassine@quart.app" expires="14:42" />);
    expect(document.querySelector('h1')!.textContent).toBe('Code de vérification');
    expect(document.body.textContent).toContain("pour yassine@quart.app.");
    expect(document.body.textContent).toContain('Cette étape expire à 14:42.');
    const code = byId('code') as HTMLInputElement;
    expect(code.getAttribute('autocomplete')).toBe('one-time-code');
    expect(code.getAttribute('inputmode')).toBe('numeric');
    code.value = '193 664';
    await click(submit());
    expect((actions.verifyAction.mock.calls[0]![1] as FormData).get('method')).toBe('totp');
    expect(byId('verify-problem').textContent).toBe('Code incorrect. Entrez le code affiché en ce moment.');
    expect((byId('code') as HTMLInputElement).value).toBe('193 664');
    expect(document.activeElement).toBe(byId('code'));
  });

  it('"Utiliser un code de secours" swaps the field in place, and back', () => {
    mount(<VerifyForm locale="fr" email="yassine@quart.app" expires="14:42" />);
    const swap = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Utiliser un code de secours')!;
    act(() => swap.click());
    expect(document.querySelector('h1')!.textContent).toBe('Code de secours');
    expect(document.querySelector('label[for="code"]')!.textContent).toBe('Code de secours');
    expect((document.querySelector('input[name="method"]') as HTMLInputElement).value).toBe('recovery');
    expect(byId('code').getAttribute('placeholder')).toBe('xxxx-xxxx');
    expect(document.activeElement).toBe(byId('code'));
    const back = [...document.querySelectorAll('button')].find((b) => b.textContent === "Utiliser l'application d'authentification")!;
    act(() => back.click());
    expect(document.querySelector('h1')!.textContent).toBe('Code de vérification');
    expect((document.querySelector('input[name="method"]') as HTMLInputElement).value).toBe('totp');
  });
});

describe('the setup', () => {
  it('shows the key in groups of four, then the ten codes once, with a download and the way on', async () => {
    mount(<SetupFlow locale="fr" setup={{ qr: 'data:image/png;base64,AAAA', secret: 'MZXW6YTBK4HN3LPQWE7VNSA5TGD2RCJF' }} />);
    expect(document.querySelector('h1')!.textContent).toBe('Activez la double authentification');
    expect(document.querySelector('img')!.getAttribute('alt')).toBe('Code QR à scanner');
    const groups = [...document.querySelectorAll('#setup-key span')].map((s) => s.textContent);
    expect(groups).toEqual(['MZXW', '6YTB', 'K4HN', '3LPQ', 'WE7V', 'NSA5', 'TGD2', 'RCJF']);
    // the code field is named by the step's sentence
    expect(document.querySelector('label[for="setup-code"]')!.textContent).toBe("Entrez le code à 6 chiffres affiché par l'application");

    (byId('setup-code') as HTMLInputElement).value = '482913';
    await click(submit());

    expect(document.querySelector('h1')!.textContent).toBe('Gardez vos codes de secours');
    expect(document.body.textContent).toContain('Étape 2 sur 2');
    const list = document.querySelector('ul[aria-label="Codes de secours"]')!;
    expect([...list.querySelectorAll('li')].map((li) => li.textContent)).toHaveLength(10);
    const onward = [...document.querySelectorAll('a')].find((l) => l.textContent === "J'ai noté mes codes")!;
    expect(onward.getAttribute('href')).toBe('/admin');
    // nothing sends the seller away while the codes are on screen
    expect(router.replace).not.toHaveBeenCalled();

    // "Télécharger" saves a .txt with the ten codes
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((b: Blob) => {
      blobs.push(b);
      return 'blob:codes';
    });
    URL.revokeObjectURL = vi.fn();
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('quart-vendeur-2026-11-12.txt');
    });
    const download = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Télécharger')!;
    act(() => download.click());
    expect(clicked).toHaveBeenCalledOnce();
    // jsdom's Blob has no .text()
    const text = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsText(blobs[0]!);
    });
    expect(text).toContain('yassine@quart.app');
    for (const code of ['k7mp-3xq9', 'w2rf-h9na']) expect(text).toContain(code);
    clicked.mockRestore();
  });

  it('"Copier" puts the ten codes on the clipboard, one per line, and says "Copié"', async () => {
    const writeText = vi.fn(async (text: string) => void text);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    mount(<SetupFlow locale="fr" setup={{ qr: 'data:image/png;base64,AAAA', secret: 'MZXW6YTBK4HN3LPQWE7VNSA5TGD2RCJF' }} />);
    (byId('setup-code') as HTMLInputElement).value = '482913';
    await click(submit());
    const copy = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Copier')!;
    await act(async () => copy.click());
    const shown = [...document.querySelectorAll('ul[aria-label="Codes de secours"] li')].map((li) => li.textContent);
    expect(writeText).toHaveBeenCalledOnce();
    expect(writeText.mock.calls[0]![0].split(/\r?\n/)).toEqual(shown);
    expect(copy.textContent).toBe('Copié');
    expect(document.querySelector('[role="status"]')!.textContent).toBe('Copié');
  });

  it('a wrong code keeps the digits and puts the focus back in the field', async () => {
    actions.confirmSetupAction.mockResolvedValueOnce({
      ...{ error: 'Code incorrect. Entrez le code affiché en ce moment.', values: { code: '000000' } },
    } as never);
    mount(<SetupFlow locale="fr" setup={{ qr: 'data:image/png;base64,AAAA', secret: 'MZXW6YTBK4HN3LPQWE7VNSA5TGD2RCJF' }} />);
    (byId('setup-code') as HTMLInputElement).value = '000000';
    await click(submit());
    expect(byId('setup-problem').textContent).toBe('Code incorrect. Entrez le code affiché en ce moment.');
    expect((byId('setup-code') as HTMLInputElement).value).toBe('000000');
    expect(document.activeElement).toBe(byId('setup-code'));
  });

  it('opened by a signed-in seller with no codes to show, it moves on to /admin', () => {
    mount(<SetupFlow locale="fr" setup={null} />);
    expect(router.replace).toHaveBeenCalledWith('/admin');
  });
});
