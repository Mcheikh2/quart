/**
 * The real Clerk behind the seam: `@clerk/nextjs` Core 3's server API (`auth()`, `clerkClient`,
 * `verifyToken`, `verifyWebhook`). Its modules are imported when a method first runs, never when
 * this file loads, so tests and scripts that use the fake never load them. Only `clerk.ts` builds
 * it, and only once `clerkMode()` says `live`.
 */
import type { User } from '@clerk/nextjs/server';
import { eventFromWebhook, fullName, secondFactorAge, type ClerkSeam, type ClerkUserInfo } from './clerk-types';

const server = () => import('@clerk/nextjs/server');

/** A Clerk Backend API error with this HTTP status (`ClerkAPIResponseError.status`). */
const hasStatus = (err: unknown, status: number) => (err as { status?: unknown } | null)?.status === status;

export function userInfoFromUser(user: User): ClerkUserInfo {
  const primary = user.primaryEmailAddress;
  return {
    id: user.id,
    primaryEmail: primary?.emailAddress ?? null,
    emailVerified: primary?.verification?.status === 'verified',
    name: fullName(user.firstName, user.lastName),
    totpEnabled: user.totpEnabled,
    unsafeMetadata: (user.unsafeMetadata ?? {}) as Record<string, unknown>,
  };
}

/** "Yassine Amri" → first "Yassine", last "Amri"; one word is a first name only. */
function splitName(name: string): { firstName: string; lastName?: string } {
  const [first = '', ...rest] = name.trim().split(/\s+/);
  return rest.length > 0 ? { firstName: first, lastName: rest.join(' ') } : { firstName: first };
}

export function liveClerk(): ClerkSeam {
  return {
    async currentUserId() {
      const { auth } = await server();
      return (await auth()).userId ?? null;
    },

    async verifySessionToken(token, { authorizedParties }) {
      // Clerk checks `azp` only when the list has an entry: an empty one would accept any origin.
      const parties = authorizedParties.map((p) => p.trim()).filter(Boolean);
      if (parties.length === 0) return null;
      const { clerkClient, verifyToken } = await server();
      let claims: Awaited<ReturnType<typeof verifyToken>>;
      try {
        // signature, expiry and `azp` (one of authorizedParties), checked networklessly once the
        // instance's keys are cached
        claims = await verifyToken(token, { secretKey: process.env.CLERK_SECRET_KEY, authorizedParties: parties });
      } catch {
        return null;
      }
      const userId = claims.sub;
      const sessionId = claims.sid;
      if (typeof userId !== 'string' || typeof sessionId !== 'string') return null;
      if (claims.sts !== undefined && claims.sts !== 'active') return null;
      // A token stays valid for its minute even after its session ends: ask Clerk whether the
      // session is still open, so a token replayed after sign-out is refused.
      try {
        const session = await (await clerkClient()).sessions.getSession(sessionId);
        return session.status === 'active' && session.userId === userId ? { userId } : null;
      } catch (err) {
        if (hasStatus(err, 404)) return null;
        throw err;
      }
    },

    async getUser(id) {
      const { clerkClient } = await server();
      try {
        return userInfoFromUser(await (await clerkClient()).users.getUser(id));
      } catch (err) {
        if (hasStatus(err, 404)) return null;
        throw err;
      }
    },

    async findUserByEmail(email) {
      const { clerkClient } = await server();
      const { data } = await (await clerkClient()).users.getUserList({ emailAddress: [email], limit: 1 });
      return data[0] ? userInfoFromUser(data[0]) : null;
    },

    async secondFactorAgeMinutes() {
      const { auth } = await server();
      return secondFactorAge((await auth()).factorVerificationAge);
    },

    async verifyWebhook(req) {
      const { verifyWebhook } = await import('@clerk/nextjs/webhooks');
      // The signing secret comes from CLERK_WEBHOOK_SIGNING_SECRET. Its type names Next's request
      // classes only; it reads a standard Request as well (`isRequestWebAPI`).
      const evt = await verifyWebhook(req as unknown as Parameters<typeof verifyWebhook>[0]);
      return eventFromWebhook({ type: evt.type, data: evt.data });
    },

    async createUser({ email, password, name }) {
      const { clerkClient } = await server();
      // An address set through the Backend API is verified (the command line is run by the seller).
      const user = await (await clerkClient()).users.createUser({ emailAddress: [email], password, ...splitName(name) });
      return user.id;
    },

    async deleteUser(id) {
      const { clerkClient } = await server();
      try {
        await (await clerkClient()).users.deleteUser(id);
      } catch (err) {
        if (!hasStatus(err, 404)) throw err;
      }
    },

    async signOut() {
      const { auth, clerkClient } = await server();
      const { sessionId } = await auth();
      if (sessionId) await (await clerkClient()).sessions.revokeSession(sessionId);
    },
  };
}
