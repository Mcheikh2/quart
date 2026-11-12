/**
 * Runs once when a Next server starts, before it handles a request (not while `next build` runs).
 * The Clerk configuration is checked here, so a production server with fake mode on, or without
 * its Clerk keys, refuses to start (`clerkMode`, spec §8).
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { clerkMode } = await import('@/server/env');
  if (process.env.NODE_ENV === 'production') clerkMode();
}
