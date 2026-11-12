'use server';

/**
 * The signed-in seller's actions. Each one starts with `requireAdmin()`: a server action can be
 * posted to without its page, so only its own check counts (test/admin-actions-guard.test.ts).
 */
import { redirect } from 'next/navigation';
import { revokeAdminSession } from '@/server/admin/auth';
import { adminCookieToken, clearAdminCookie, requireAdmin } from '@/server/admin/session';
import { getDb } from '@/server/db/client';

/** "Se déconnecter": ends the session (the row, not only the cookie) and goes back to the login. */
export async function signOutAction(): Promise<void> {
  await requireAdmin();
  const token = await adminCookieToken();
  if (token) await revokeAdminSession(await getDb(), token);
  await clearAdminCookie();
  redirect('/admin/login');
}
