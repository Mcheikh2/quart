'use server';

/**
 * Every later sign-in's second step: a code from the authenticator, or a recovery code. It checks
 * the challenge itself (a seller past the password, with an authenticator), so anyone else goes
 * back to the login before anything is written.
 */
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { adminChallengeFromToken, adminVerify } from '@/server/admin/auth';
import { adminTime } from '@/server/admin/clock';
import { adminCookieToken, setAdminCookie } from '@/server/admin/session';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { formText, type VerifyMode, type VerifyState } from '../form-state';

export async function verifyAction(_prev: VerifyState, form: FormData): Promise<VerifyState> {
  const token = await adminCookieToken();
  const db = await getDb();
  const now = new Date();
  const challenge = token ? await adminChallengeFromToken(db, token, now) : null;
  if (!token || !challenge) redirect('/admin/login');
  if (challenge.next === 'setup') redirect('/admin/setup');

  const mode: VerifyMode = formText(form, 'method') === 'recovery' ? 'recovery' : 'totp';
  const code = formText(form, 'code');
  const res = await adminVerify(db, token, mode === 'recovery' ? { recoveryCode: code } : { code }, now);
  if (res.ok) {
    await setAdminCookie(res.token, res.expiresAt);
    redirect('/admin');
  }
  if (res.reason === 'expired') redirect('/admin/login');

  const locale = await getRequestLocale();
  // the typed code stays in the field, so a typo can be seen
  const values = { code };
  if (res.reason === 'locked') {
    return { error: t(locale, 'admin.login.locked', { time: adminTime(res.until, locale) }), locked: true, mode, values };
  }
  return { error: t(locale, mode === 'recovery' ? 'admin.verify.wrongRecovery' : 'admin.verify.wrong'), mode, values };
}
