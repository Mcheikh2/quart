'use server';

/**
 * The first second step: a code from the new authenticator turns it on. It checks the challenge
 * itself (a seller past the password, with no authenticator yet), so anyone else goes back to the
 * login before anything is written.
 */
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { adminChallengeFromToken, adminSetupConfirm } from '@/server/admin/auth';
import { adminCookieToken, setAdminCookie } from '@/server/admin/session';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { formText, type SetupState } from '../form-state';

export async function confirmSetupAction(_prev: SetupState, form: FormData): Promise<SetupState> {
  const token = await adminCookieToken();
  const db = await getDb();
  const now = new Date();
  const challenge = token ? await adminChallengeFromToken(db, token, now) : null;
  if (!token || !challenge) redirect('/admin/login');
  if (challenge.next === 'verify') redirect('/admin/verify');

  const code = formText(form, 'code');
  const res = await adminSetupConfirm(db, token, code, now);
  if (!res.ok) {
    return { error: t(await getRequestLocale(), 'admin.verify.wrong'), values: { code } };
  }
  // the session is open now; the codes stay on screen until "J'ai noté mes codes"
  await setAdminCookie(res.token, res.expiresAt);
  return { codes: res.recoveryCodes, email: challenge.email, issuedAt: now.toISOString() };
}
