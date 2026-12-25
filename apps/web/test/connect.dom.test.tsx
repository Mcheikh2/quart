// @vitest-environment jsdom
/**
 * `/connect` in the browser: Connect asks the server for a code and takes it to the app on
 * 127.0.0.1, Cancel tells the app so, and nothing happens without a click. Then the log-in that
 * comes back to it (`next`), at each place it ends.
 */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '@quart/shared';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  leaveTo: vi.fn(),
  flows: {
    signIn: { state: vi.fn(), password: vi.fn(), secondFactor: vi.fn(), resendEmailCode: vi.fn(), restart: vi.fn() },
    signOut: vi.fn(),
  },
  actions: { connectDeviceAction: vi.fn(), logoutAction: vi.fn(async () => {}), logoutToConnectAction: vi.fn(async () => {}) },
}));
vi.mock('@/app/(auth)/clerk-flows', () => ({ useFlows: () => h.flows, useNavigate: () => h.navigate }));
vi.mock('@/app/(auth)/actions', () => h.actions);
vi.mock('@/app/(auth)/connect/callback', async (original) => ({
  ...(await original<typeof import('@/app/(auth)/connect/callback')>()),
  leaveTo: h.leaveTo,
}));

import { ConnectForm } from '@/app/(auth)/connect/ConnectForm';
import type { ConnectRequest } from '@/app/(auth)/connect/request';
import { SignOutLine } from '@/app/(auth)/flow-ui';
import { LoginForm } from '@/app/(auth)/login/LoginForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const STATE = 'S'.repeat(43);
const CODE = 'K'.repeat(43);
const REQUEST: ConnectRequest = { port: '51234', state: STATE, challenge: 'c'.repeat(43), device: 'PC-SARA', platform: 'windows' };
const NEXT = '/connect?port=51234';

let root: Root | null = null;
function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label)!;
const pause = () => new Promise((r) => setTimeout(r, 5));
const click = (label: string, times = 1) =>
  act(async () => {
    for (let i = 0; i < times; i++) button(label).click();
    await pause();
  });

beforeEach(() => {
  vi.clearAllMocks();
  h.flows.signIn.state.mockResolvedValue(null);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('ConnectForm', () => {
  const show = () => mount(<ConnectForm locale="fr" request={REQUEST} account="user-1" />);
  const [connect, cancel] = [t('fr', 'auth.connect.submit'), t('fr', 'common.cancel')];

  it('does nothing until it is clicked', async () => {
    show();
    await act(pause);
    expect(h.actions.connectDeviceAction).not.toHaveBeenCalled();
    expect(h.leaveTo).not.toHaveBeenCalled();
  });

  it('Connect makes one code, however often it is clicked, and takes it to the app', async () => {
    h.actions.connectDeviceAction.mockResolvedValue({ code: CODE });
    show();
    await click(connect, 2);
    expect(h.actions.connectDeviceAction.mock.calls).toEqual([[REQUEST, 'user-1']]);
    expect(h.leaveTo.mock.calls).toEqual([[`http://127.0.0.1:51234/callback?code=${CODE}&state=${STATE}`]]);
    // while the browser leaves, neither button does anything more
    expect(button(connect).disabled).toBe(true);
    expect(button(cancel).disabled).toBe(true);
  });

  it('Cancel tells the app, and makes no code', async () => {
    show();
    await click(cancel);
    expect(h.actions.connectDeviceAction).not.toHaveBeenCalled();
    expect(h.leaveTo.mock.calls).toEqual([[`http://127.0.0.1:51234/callback?error=cancelled&state=${STATE}`]]);
    expect(button(connect).disabled).toBe(true);
  });

  it('a refusal is said, the browser stays, and the next click tries again', async () => {
    h.actions.connectDeviceAction.mockResolvedValueOnce({ error: 'Une erreur.' }).mockResolvedValueOnce({ code: CODE });
    show();
    await click(connect);
    expect(document.querySelector('[role=alert]')!.textContent).toBe('Une erreur.');
    expect(h.leaveTo).not.toHaveBeenCalled();
    await click(connect);
    expect(h.leaveTo).toHaveBeenCalledOnce();
  });

  it('a server that can’t be reached is an error on the page, not a broken one', async () => {
    h.actions.connectDeviceAction.mockRejectedValue(new TypeError('Failed to fetch'));
    show();
    await click(connect);
    expect(document.querySelector('[role=alert]')!.textContent).toBe(t('fr', 'auth.generic'));
    expect(button(connect).disabled).toBe(false);
  });
});

describe('the log-in, for the app', () => {
  const type = (id: string, value: string) => {
    const el = document.getElementById(id) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    act(() => void el.dispatchEvent(new Event('input', { bubbles: true })));
  };
  const submit = () =>
    act(async () => {
      document.querySelector<HTMLButtonElement>('form button[type=submit]')!.click();
      await pause();
    });
  async function logIn(next?: string) {
    mount(<LoginForm locale="fr" next={next} />);
    type('email', 'sara@example.com');
    type('password', 'long-enough-1');
    await submit();
  }

  it('comes back to the page once signed in, or found signed in already', async () => {
    h.flows.signIn.password.mockResolvedValue({ ok: true, status: 'signed_in' });
    await logIn(NEXT);
    expect(document.body.textContent).toContain(t('fr', 'auth.connect.loginLede'));
    expect(h.navigate.mock.calls).toEqual([[NEXT, { reload: true }]]);
    act(() => root!.unmount());

    h.navigate.mockClear();
    h.flows.signIn.password.mockResolvedValue({ ok: false, error: { code: 'session_exists' } });
    await logIn(NEXT);
    expect(h.navigate.mock.calls).toEqual([[NEXT, { reload: true }]]);
  });

  it('comes back after the code step too', async () => {
    h.flows.signIn.password.mockResolvedValue({ ok: true, status: 'needs_second_factor' });
    h.flows.signIn.secondFactor.mockResolvedValue({ ok: true, status: 'signed_in' });
    await logIn(NEXT);
    expect(h.navigate).not.toHaveBeenCalled();
    type('code', '424242');
    await submit();
    expect(h.navigate.mock.calls).toEqual([[NEXT, { reload: true }]]);
  });

  it('without next, goes where it always did', async () => {
    h.flows.signIn.password.mockResolvedValue({ ok: true, status: 'signed_in' });
    await logIn();
    expect(document.body.textContent).toContain(t('fr', 'auth.login.lede'));
    expect(h.navigate.mock.calls).toEqual([['/', { reload: true }]]);
  });
});

describe('"Pas votre compte ? Se déconnecter"', () => {
  const line = () => mount(<SignOutLine question="Pas votre compte ?" label="Se déconnecter" to={NEXT} action={h.actions.logoutToConnectAction} />);

  it('signs out and comes back to the page', async () => {
    h.flows.signOut.mockResolvedValue(undefined);
    line();
    await click('Se déconnecter');
    expect(h.navigate.mock.calls).toEqual([[NEXT, { reload: true }]]);
    expect(h.actions.logoutToConnectAction).not.toHaveBeenCalled();
  });

  it('through the server when Clerk’s sign-out fails in the browser', async () => {
    h.flows.signOut.mockRejectedValue(new Error('offline'));
    line();
    await click('Se déconnecter');
    expect(h.actions.logoutToConnectAction).toHaveBeenCalledOnce();
    expect(h.actions.logoutAction).not.toHaveBeenCalled();
  });
});
