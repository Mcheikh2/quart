'use server';

/**
 * The seller's sign-in steps are Clerk's custom flows in the browser (`AdminLoginForm`,
 * `SetupFlow`, `VerifyForm`, through `clerk-flows.ts`). What remains on the server is the way out
 * of them without JS, or when Clerk's sign-out fails in the browser: "Annuler et se déconnecter",
 * "Recommencer". It ends a SELLER's Clerk session only, never a customer's, and writes nothing.
 */
import { redirect } from 'next/navigation';
import { getClerk } from '@/server/auth/clerk';
import { resolveClerkUser } from '@/server/auth/viewer';
import { getDb } from '@/server/db/client';

export async function cancelChallengeAction(): Promise<void> {
  const clerk = getClerk();
  const clerkUserId = await clerk.currentUserId();
  if (clerkUserId && (await resolveClerkUser(await getDb(), clerkUserId, new Date())).kind === 'super_admin') {
    await clerk.signOut();
  }
  redirect('/admin/login');
}
