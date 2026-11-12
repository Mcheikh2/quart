'use server';

/**
 * The authenticator's setup is Clerk's, in the browser (`createTOTP`, `verifyTOTP`, the backup
 * codes, after a fresh password check: `SetupFlow`). Quart's server keeps Clerk's answer about a
 * user for a minute (`clerk-users.ts`), so once Clerk has turned the authenticator on, the setup
 * says so here and the server forgets its "no authenticator yet": the new seller is let in at once
 * instead of being sent back to the setup for up to a minute.
 *
 * It writes nothing and forgets only the caller's own entry, so it needs no seller check: anyone
 * calling it only makes the next request ask Clerk again.
 */
import { getClerk } from '@/server/auth/clerk';
import { forgetClerkUser } from '@/server/auth/clerk-users';

export async function totpEnabledAction(): Promise<void> {
  const clerkUserId = await getClerk().currentUserId();
  if (clerkUserId) forgetClerkUser(clerkUserId);
}
