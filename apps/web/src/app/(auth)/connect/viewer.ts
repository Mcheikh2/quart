import { redirect } from 'next/navigation';
import { clerkHome, currentClerkAccount } from '@/server/auth/clerk-home';
import type { Viewer } from '@/server/auth/viewer';
import { customerHome } from '@/server/company-status';
import { loginPath, type ConnectRequest } from './request';

/**
 * The signed-in person who may connect a computer. Nobody signed in goes to the log-in, which comes
 * back to this request; an account that can't track (no company yet, deactivated, a seller, a
 * suspended company) goes to its own place, which says why.
 */
export async function connectViewer(request: ConnectRequest): Promise<Viewer> {
  const account = await currentClerkAccount();
  if (!account) redirect(loginPath(request));
  const { resolved } = account;
  if (resolved.kind !== 'viewer' || customerHome(resolved.viewer)) redirect(clerkHome(resolved));
  return resolved.viewer;
}
