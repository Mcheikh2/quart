'use server';

/**
 * The seller's first sign-in step. These actions answer anyone (that is their job), so they guard
 * themselves differently from the other admin actions: the password step decides everything in
 * `adminPasswordStep` (lock first, then one password check), and cancelling only ever ends an
 * `admin` session or challenge, never a customer's.
 */
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { adminPasswordStep, revokeAdminSession } from '@/server/admin/auth';
import { adminTime } from '@/server/admin/clock';
import { adminCookieToken, clearAdminCookie, setAdminCookie } from '@/server/admin/session';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { formText, type AdminLoginState } from '../form-state';

/** Email and password: a 10-minute challenge cookie, then setup or verify. */
export async function adminLoginAction(_prev: AdminLoginState, form: FormData): Promise<AdminLoginState> {
  const email = formText(form, 'email');
  const res = await adminPasswordStep(await getDb(), { email, password: formText(form, 'password'), now: new Date() });
  if (res.ok) {
    await setAdminCookie(res.token, res.expiresAt);
    redirect(res.next === 'setup' ? '/admin/setup' : '/admin/verify');
  }
  const locale = await getRequestLocale();
  // the address stays; the password is cleared (the form resets to its default values)
  const values = { email };
  if (res.reason === 'locked') {
    return { error: t(locale, 'admin.login.locked', { time: adminTime(res.until, locale) }), locked: true, values };
  }
  return { error: t(locale, 'auth.invalid'), values };
}

/** "Annuler et se déconnecter", "Recommencer": ends the challenge (or session) and starts over. */
export async function cancelChallengeAction(): Promise<void> {
  const token = await adminCookieToken();
  if (token) await revokeAdminSession(await getDb(), token);
  await clearAdminCookie();
  redirect('/admin/login');
}
