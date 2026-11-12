'use server';

/**
 * The seller's sign-in step. Since Plan 3C the password and the authenticator are Clerk's: Plan 3C
 * Task 4 wires this form to Clerk's custom sign-in flow in the browser. Until then the password
 * step checks nothing and writes nothing (Quart has no passwords any more), and says so with the
 * generic message. Cancelling ends a SELLER's Clerk session only, never a customer's.
 */
import { redirect } from 'next/navigation';
import { t } from '@quart/shared';
import { getClerk } from '@/server/auth/clerk';
import { resolveClerkUser } from '@/server/auth/viewer';
import { getDb } from '@/server/db/client';
import { getRequestLocale } from '@/server/locale';
import { formText, type AdminLoginState } from '../form-state';

export async function adminLoginAction(_prev: AdminLoginState, form: FormData): Promise<AdminLoginState> {
  return { error: t(await getRequestLocale(), 'auth.generic'), values: { email: formText(form, 'email') } };
}

/** "Annuler et se déconnecter", "Recommencer": a seller's session ends, and the login starts over. */
export async function cancelChallengeAction(): Promise<void> {
  const clerk = getClerk();
  const clerkUserId = await clerk.currentUserId();
  if (clerkUserId && (await resolveClerkUser(await getDb(), clerkUserId, new Date())).kind === 'super_admin') {
    await clerk.signOut();
  }
  redirect('/admin/login');
}
