import { redirect } from 'next/navigation';
import { clerkHome, currentClerkAccount } from '@/server/auth/clerk-home';

/**
 * The way in, and where the sign-in screens go once Clerk has signed someone in: each signed-in
 * Clerk account to its own place (`clerkHome`), everyone else to the log-in.
 */
export default async function Home() {
  const account = await currentClerkAccount();
  redirect(account ? clerkHome(account.resolved) : '/login');
}
