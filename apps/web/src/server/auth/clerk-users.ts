/**
 * Clerk users as the hot paths read them: the linking of an unlinked Clerk account (on every
 * customer request it makes until it is linked or has a company) and the seller's guard (the
 * authenticator, on every admin request). Each answer is kept for a minute, per seam and in this
 * process only, so a session looping on a page costs one Backend API call a minute instead of one
 * per request (Clerk rate-limits the Backend API per instance: spending it would lock the seller
 * out). An unknown id is remembered too. The map is bounded: the oldest entry goes first.
 *
 * Clerk's `user.updated` and `user.deleted` webhooks make Quart forget a user at once
 * (`forgetClerkUser`), so a change made in Clerk counts within seconds, and at worst a minute.
 */
import { getClerk } from './clerk';
import type { ClerkSeam, ClerkUserInfo } from './clerk-types';

export const CLERK_USER_TTL_MS = 60_000;
export const CLERK_USER_CACHE_MAX = 500;

interface Entry {
  at: number;
  user: ClerkUserInfo | null;
}

const caches = new WeakMap<ClerkSeam, Map<string, Entry>>();

function cacheOf(clerk: ClerkSeam): Map<string, Entry> {
  let cache = caches.get(clerk);
  if (!cache) {
    cache = new Map();
    caches.set(clerk, cache);
  }
  return cache;
}

/** The Clerk user `id` (null when Clerk doesn't know it), from the cache while it is under a minute old. */
export async function clerkUser(id: string, now: Date = new Date(), clerk: ClerkSeam = getClerk()): Promise<ClerkUserInfo | null> {
  const cache = cacheOf(clerk);
  const hit = cache.get(id);
  const age = hit ? now.getTime() - hit.at : Infinity;
  if (hit && age >= 0 && age <= CLERK_USER_TTL_MS) {
    // the most recently used is the last to go
    cache.delete(id);
    cache.set(id, hit);
    return hit.user;
  }
  // a failure (Clerk down, a 429) is not remembered: the next request asks again
  const user = await clerk.getUser(id);
  cache.delete(id);
  while (cache.size >= CLERK_USER_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(id, { at: now.getTime(), user });
  return user;
}

/** Forgets what Clerk said about `id` (its webhooks call this when the user changes or goes). */
export function forgetClerkUser(id: string, clerk: ClerkSeam = getClerk()): void {
  caches.get(clerk)?.delete(id);
}
