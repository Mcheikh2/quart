'use server';

import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { acceptInviteFlow, loginFlow, signUpFlow, type FlowResult } from '@/server/auth-flows';
import { revokeSession } from '@/server/auth/sessions';
import { getDb } from '@/server/db/client';
import { SESSION_COOKIE } from '@/server/errors';
import { getRequestLocale } from '@/server/locale';
import { clearSessionCookie, setSessionCookie } from '@/server/web-session';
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

async function finish(res: FlowResult, form: FormData, keys: string[]): Promise<FormState> {
  if (!res.ok) return { error: res.error, field: res.field, values: keep(form, keys) };
  await setSessionCookie(res.token);
  redirect('/today');
}

async function context() {
  return { db: await getDb(), ctx: { locale: await getRequestLocale(), now: new Date() } };
}

export async function signUpAction(_prev: FormState, form: FormData): Promise<FormState> {
  const { db, ctx } = await context();
  return finish(await signUpFlow(db, form, ctx), form, [
    'companyName',
    'ownerName',
    'email',
    'timezone',
    'locale',
  ]);
}

export async function loginAction(_prev: FormState, form: FormData): Promise<FormState> {
  const { db, ctx } = await context();
  return finish(await loginFlow(db, form, ctx), form, ['email']);
}

export async function acceptInviteAction(
  token: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { db, ctx } = await context();
  return finish(await acceptInviteFlow(db, token, form, ctx), form, ['name']);
}

export async function logoutAction(): Promise<void> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (token) await revokeSession(await getDb(), token);
  await clearSessionCookie();
  redirect('/login');
}
