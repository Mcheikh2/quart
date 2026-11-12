import { cache } from 'react';
import { redirect } from 'next/navigation';
import { getClerk } from '@/server/auth/clerk';
import { viewerFromClerkUser, type Viewer } from '@/server/auth/viewer';
import { customerHome } from '@/server/company-status';
import { getDb } from '@/server/db/client';

/**
 * The customer signed in on the web, whatever their company's status: Clerk's session user (read
 * live, through the seam), then their Quart user and membership (`viewerFromClerkUser`). A device
 * key never counts. Pages that must open for a suspended company's members (`/suspended`, sign-in,
 * the language switch) use this; everything else uses `requireWebViewer`.
 */
export const getWebViewer = cache(async (): Promise<Viewer | null> => {
  const clerkUserId = await getClerk().currentUserId();
  if (!clerkUserId) return null;
  return viewerFromClerkUser(await getDb(), clerkUserId, new Date());
});

/**
 * The signed-in customer, for every customer page and server action. Nobody signed in goes to
 * `/login`, and a suspended company's member to `/suspended` (`customerHome`). Server actions call
 * it themselves (through `runAction`), because an action can be posted to without its page.
 */
export async function requireWebViewer(): Promise<Viewer> {
  const viewer = await getWebViewer();
  if (!viewer) redirect('/login');
  const home = customerHome(viewer);
  if (home) redirect(home);
  return viewer;
}
