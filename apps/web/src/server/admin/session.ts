/**
 * The seller's cookie, `quart_admin`, and the guard every admin page and server action uses.
 *
 * The cookie is sent only to `/admin` (so no customer page or API route ever receives it), is
 * httpOnly and sameSite strict (no cross-site request carries it), and secure in production. It
 * holds a challenge after the password, then the seller session's own token; the customer cookie
 * (`quart_session`) is never read here, and this one is never read on the customer side.
 */
import { cache } from 'react';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { getDb } from '@/server/db/client';
import { adminFromToken, type AdminViewer } from './auth';

export type { AdminViewer } from './auth';
export { adminFromToken } from './auth';

export const ADMIN_COOKIE = 'quart_admin';
export const ADMIN_COOKIE_PATH = '/admin';

const cookieAttributes = () => ({
  httpOnly: true,
  sameSite: 'strict' as const,
  secure: process.env.NODE_ENV === 'production',
  path: ADMIN_COOKIE_PATH,
});

/** The token in the seller's cookie (a challenge or a session), if any. */
export async function adminCookieToken(): Promise<string | null> {
  return (await cookies()).get(ADMIN_COOKIE)?.value || null;
}

/** The signed-in seller, or null (no cookie, a challenge only, expired, or not a seller). */
export const getAdmin = cache(async (): Promise<AdminViewer | null> => {
  const token = await adminCookieToken();
  if (!token) return null;
  return adminFromToken(await getDb(), token, new Date());
});

/**
 * The signed-in seller, for every admin page and server action; anyone else goes to
 * /admin/login. Every admin action calls it as its first statement (a server action can be
 * posted to without its page, so a page's check doesn't cover it).
 */
export async function requireAdmin(): Promise<AdminViewer> {
  const admin = await getAdmin();
  if (!admin) redirect('/admin/login');
  return admin;
}

/** Sets the cookie to a challenge's or a session's token, until it ends. */
export async function setAdminCookie(token: string, expires: Date): Promise<void> {
  (await cookies()).set(ADMIN_COOKIE, token, { ...cookieAttributes(), expires });
}

/** Clears it, on the same path (a cookie is only replaced by one with its own path). */
export async function clearAdminCookie(): Promise<void> {
  (await cookies()).set(ADMIN_COOKIE, '', { ...cookieAttributes(), maxAge: 0 });
}
