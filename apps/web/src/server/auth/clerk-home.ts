/**
 * Where a signed-in Clerk account belongs on the web (spec §5.1), from what it is
 * to Quart (`resolveClerkUser`):
 *
 * - a customer: Today, or /suspended for a suspended company's member (`customerHome`);
 * - no Quart user yet: /finish, which shows the pending invitation for its verified address if
 *   there is one, else "Terminer la création de votre entreprise";
 * - a deactivated member: the log-in page, which says so and offers to sign out;
 * - a seller: /admin, whose own guard decides the rest.
 *
 * Never a 500: every kind has a page.
 */
import { customerHome } from '@/server/company-status';
import { getDb } from '@/server/db/client';
import { getClerk } from './clerk';
import { resolveClerkUser, type ResolvedClerkUser } from './viewer';

export function clerkHome(resolved: ResolvedClerkUser): string {
  switch (resolved.kind) {
    case 'viewer':
      return customerHome(resolved.viewer) ?? '/today';
    case 'no_user':
      return '/finish';
    case 'deactivated':
      return '/login';
    case 'super_admin':
      return '/admin';
  }
}

/** The signed-in Clerk account of this request, resolved; null when nobody is signed in to Clerk. */
export async function currentClerkAccount(
  now: Date = new Date(),
): Promise<{ clerkUserId: string; resolved: ResolvedClerkUser } | null> {
  const clerkUserId = await getClerk().currentUserId();
  if (!clerkUserId) return null;
  return { clerkUserId, resolved: await resolveClerkUser(await getDb(), clerkUserId, now) };
}
