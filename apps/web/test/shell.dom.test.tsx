// @vitest-environment jsdom
/**
 * Focus in the shell and the log-in form, in a DOM (jsdom): the account menu closes when the
 * keyboard leaves it, and a failed log-in puts the focus back in the (cleared) password field
 * however it was submitted.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

// The real actions open the database; the menu only needs its sign-out.
const actions = vi.hoisted(() => ({ logoutAction: vi.fn(async () => {}) }));
vi.mock('@/app/(auth)/actions', () => actions);

// Clerk's side of the log-in (clerk-flows.dom.test.tsx covers the rest): a refused password.
const flows = vi.hoisted(() => ({
  signIn: {
    state: vi.fn(async () => null),
    password: vi.fn(async () => ({ ok: false as const, error: { code: 'form_password_incorrect' } })),
  },
  signOut: vi.fn(async () => {}),
}));
vi.mock('@/app/(auth)/clerk-flows', () => ({ useFlows: () => flows, useNavigate: () => vi.fn() }));

import { AccountMenu } from '@/app/(app)/AccountMenu';
import { LoginForm } from '@/app/(auth)/login/LoginForm';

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
});

const byId = (id: string) => document.getElementById(id)!;

describe('AccountMenu', () => {
  function open() {
    mount(
      <>
        <button id="before">Avant</button>
        <AccountMenu initials="SF" name="Sami Ferchichi" company="Medina Digital" label="Votre compte" logout="Se déconnecter" />
        <button id="after">Après</button>
      </>,
    );
    const menu = document.querySelector('details')!;
    menu.open = true;
    const logout = menu.querySelector<HTMLButtonElement>('button[type=submit]')!;
    act(() => logout.focus());
    return { menu, logout };
  }

  it('closes when the keyboard moves focus out of it (Tab past "Se déconnecter")', () => {
    const { menu } = open();
    act(() => byId('after').focus());
    expect(menu.open).toBe(false);
    // focus stays where the keyboard put it
    expect(document.activeElement).toBe(byId('after'));
  });

  it('closes when focus goes back out before it (Shift+Tab past the avatar)', () => {
    const { menu } = open();
    act(() => byId('before').focus());
    expect(menu.open).toBe(false);
  });

  it('stays open while focus moves inside it, or leaves for nowhere (a click on its text)', () => {
    const { menu, logout } = open();
    const summary = menu.querySelector('summary')!;
    summary.tabIndex = 0; // jsdom does not treat <summary> as focusable on its own; browsers do
    act(() => summary.focus());
    expect(menu.open).toBe(true);
    act(() => logout.focus());
    expect(menu.open).toBe(true);
    // a click on non-focusable text blurs to nothing: the outside-click rule decides, not focus
    act(() => logout.blur());
    expect(menu.open).toBe(true);
  });
});

describe('LoginForm', () => {
  it('after a failed log-in from a click on the button, focus is in the cleared password field', async () => {
    mount(<LoginForm locale="fr" />);
    const email = byId('email') as HTMLInputElement;
    const password = byId('password') as HTMLInputElement;
    const submit = document.querySelector<HTMLButtonElement>('button[type=submit]')!;
    email.value = 'owner@demo.quart';
    password.value = 'wrong-password';

    // a mouse click focuses the button, which is then disabled while the log-in runs
    await act(async () => {
      submit.focus();
      submit.click();
      await new Promise((r) => setTimeout(r, 5));
    });

    expect(flows.signIn.password).toHaveBeenCalledOnce();
    expect(byId('password-error').textContent).toBe('E-mail ou mot de passe incorrect.');
    expect(document.activeElement).toBe(password);
    expect(password.value).toBe('');
    expect(email.value).toBe('owner@demo.quart');
  });

  it('does not take the focus on its own: the email field has it first, as before', () => {
    mount(<LoginForm locale="fr" />);
    expect(document.activeElement).toBe(byId('email'));
  });
});
