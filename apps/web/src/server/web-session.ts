import { cache } from 'react';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { viewerFromToken, type Viewer } from '@/server/auth/viewer';
import { SESSION_LIFETIME_MS } from '@/server/auth/sessions';
import { customerHome } from '@/server/company-status';
import { getDb } from '@/server/db/client';
import { SESSION_COOKIE } from '@/server/errors';

/**
 * The viewer behind the web session cookie, whatever their company's status. A device token never
 * counts. Pages that must open for a suspended company's members (`/suspended`, sign-in, the
 * language switch) use this; everything else uses `requireWebViewer`.
 */
export const getWebViewer = cache(async (): Promise<Viewer | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return viewerFromToken(await getDb(), token, new Date(), { kind: 'web' });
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

export async function setSessionCookie(token: string): Promise<void> {
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: SESSION_LIFETIME_MS.web / 1000,
  });
}

export async function clearSessionCookie(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
}
