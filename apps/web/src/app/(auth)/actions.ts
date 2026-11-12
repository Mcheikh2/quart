'use server';

/**
 * The sign-in pages' actions. Since Plan 3C the password, the address check and the session are
 * Clerk's, through Clerk's custom flows in the browser; Plan 3C Task 3 wires these forms to them
 * (and the company and invite steps to `signUpFlow` / `acceptInviteFlow` for the verified Clerk
 * user). Until then the three form actions write nothing and answer the generic message, so a form
 * posted without a Clerk session can't create anything. Logging out ends the Clerk session.
 */
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { getClerk } from '@/server/auth/clerk';
import { getRequestLocale } from '@/server/locale';
import type { FormState } from './form-state';

/** Entered values to show again after an error. The password is never one of them. */
function keep(form: FormData, keys: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const key of keys) {
    const v = form.get(key);
    if (typeof v === 'string') values[key] = v;
  }
  return values;
}

async function notOnClerkYet(form: FormData, keys: string[]): Promise<FormState> {
  return { error: t(await getRequestLocale(), 'auth.generic'), values: keep(form, keys) };
}

export async function signUpAction(_prev: FormState, form: FormData): Promise<FormState> {
  return notOnClerkYet(form, ['companyName', 'ownerName', 'email', 'timezone', 'locale']);
}

export async function loginAction(_prev: FormState, form: FormData): Promise<FormState> {
  return notOnClerkYet(form, ['email']);
}

export async function acceptInviteAction(
  token: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  return notOnClerkYet(form, ['name']);
}

export async function logoutAction(): Promise<void> {
  await getClerk().signOut();
  redirect('/login');
}
