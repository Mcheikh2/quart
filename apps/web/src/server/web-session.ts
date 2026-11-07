import { cache } from 'react';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { viewerFromToken, type Viewer } from '@/server/auth/viewer';
import { SESSION_LIFETIME_MS } from '@/server/auth/sessions';
import { getDb } from '@/server/db/client';
import { SESSION_COOKIE } from '@/server/errors';

/** The viewer behind the web session cookie. A device token never counts. */
export const getWebViewer = cache(async (): Promise<Viewer | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return viewerFromToken(await getDb(), token, new Date(), { kind: 'web' });
});

export async function requireWebViewer(): Promise<Viewer> {
  const viewer = await getWebViewer();
  if (!viewer) redirect('/login');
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
