'use server';

/**
 * The signed-in seller's actions. Each one starts with `requireAdmin()`: a server action can be
 * posted to without its page, so only its own check counts (test/admin-actions-guard.test.ts).
 */
import { redirect } from 'next/navigation';
import { requireAdmin } from '@/server/admin/require-admin';
import { getClerk } from '@/server/auth/clerk';

/** "Se déconnecter": ends the Clerk session and goes back to the login. */
export async function signOutAction(): Promise<void> {
  await requireAdmin();
  await getClerk().signOut();
  redirect('/admin/login');
}
