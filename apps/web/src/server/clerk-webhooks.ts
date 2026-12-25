/**
 * What Quart does with Clerk's webhooks (spec §4.3). Each handler is idempotent: Clerk (Svix)
 * retries a delivery until it gets a 2xx, and may deliver one twice.
 *
 * - `user.updated`: the verified primary address and the name go into `users`, as Clerk holds them
 *   NOW (read back through the seam), not as the event carried them: Svix doesn't keep the order
 *   and retries for hours, so an old event delivered late must not bring an old address back.
 * - Both make Quart forget what it cached about the user (`forgetClerkUser`).
 * - `user.deleted`: the person's membership is deactivated (as `deactivateMember` does: the timer
 *   closed, no team managed), their device keys revoked, the user anonymised (the address is freed)
 *   and unlinked, and it is audited. Self-deletion is off in Clerk, so this should only follow
 *   Quart's own erase (Plan 4); if it still arrives for a company's LAST active owner, the keys and
 *   the link go but the owner membership, name and address stay, so the company is never left
 *   ownerless and the owner can come back through a new Clerk account with the same verified
 *   address. The seller sees `company.owner_account_deleted`.
 * - Anything else: nothing (`session.*` included: device keys have their own lifetime, and the web
 *   reads Clerk live).
 */
import { and, eq, isNull, ne } from 'drizzle-orm';
import { audit } from '@/server/audit';
import type { ClerkEvent } from '@/server/auth/clerk-types';
import { clerkUser, forgetClerkUser } from '@/server/auth/clerk-users';
import { normalizeEmail } from '@/server/auth/sessions';
import type { Db } from '@/server/db/client';
import { deviceCodes, memberships, sessions, teamManagers, timeEntries, users } from '@/server/db/schema';
import { isValidEmail } from '@/server/email';
import { closingAt, lockMember } from '@/server/time-entries';

/** The name a deleted account keeps in its company's history. */
export const DELETED_NAME = 'Personne supprimée';

/** A deleted account's address: unique, never deliverable (`.invalid`), so the real one is free. */
export function deletedEmail(userId: string): string {
  return `deleted-${userId}@deleted.quart.invalid`;
}

const isUniqueViolation = (err: unknown) =>
  (err as { code?: unknown } | null)?.code === '23505' ||
  (err as { cause?: { code?: unknown } } | null)?.cause?.code === '23505';

export async function handleClerkEvent(db: Db, event: ClerkEvent, now: Date): Promise<void> {
  if (event.type === 'user.updated') {
    forgetClerkUser(event.user.id);
    await syncClerkUser(db, event.user.id, now);
  } else if (event.type === 'user.deleted') {
    forgetClerkUser(event.userId);
    await clerkUserDeleted(db, event.userId, now);
  }
}

/**
 * The name, unless Clerk's is empty; the primary address, only once verified and only if no other
 * Quart user has it (Clerk lets each address belong to one account, but Quart may hold one from
 * before Clerk). Both as Clerk holds them now. A Clerk user linked to nobody is left alone (linking
 * reads Clerk itself), and one Clerk no longer has is left to its `user.deleted`.
 */
async function syncClerkUser(db: Db, clerkUserId: string, now: Date): Promise<void> {
  const [user] = await db
    .select({ id: users.id, email: users.email, name: users.name })
    .from(users)
    .where(eq(users.clerkUserId, clerkUserId))
    .limit(1);
  if (!user) return;
  const info = await clerkUser(clerkUserId, now);
  if (!info) return;

  const name = info.name.trim();
  const nameChange = name && name !== user.name ? { name } : {};
  let email: string | null = null;
  if (info.emailVerified && info.primaryEmail) {
    const candidate = normalizeEmail(info.primaryEmail);
    if (candidate !== user.email && isValidEmail(candidate)) {
      const [taken] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.email, candidate), ne(users.id, user.id)))
        .limit(1);
      if (!taken) email = candidate;
    }
  }
  if (!email && !nameChange.name) return;

  const where = and(eq(users.id, user.id), eq(users.clerkUserId, info.id));
  try {
    await db.update(users).set({ ...nameChange, ...(email ? { email } : {}) }).where(where);
  } catch (err) {
    // the address was taken in between: keep the old one, still take the name
    if (!email || !isUniqueViolation(err)) throw err;
    if (nameChange.name) await db.update(users).set(nameChange).where(where);
  }
}

/** The company's active owners, locked, as `members.ts` counts them for its last-owner rule. */
async function activeOwnerIds(tx: Db, companyId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: memberships.id })
    .from(memberships)
    .where(and(eq(memberships.companyId, companyId), eq(memberships.role, 'owner'), eq(memberships.status, 'active')))
    .orderBy(memberships.id)
    .for('update');
  return rows.map((r) => r.id);
}

async function clerkUserDeleted(db: Db, clerkUserId: string, now: Date): Promise<void> {
  await db.transaction(async (transaction) => {
    const tx = transaction as unknown as Db;
    // Locked, so a second delivery waits and then finds the link gone: it does nothing.
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkUserId, clerkUserId))
      .for('update');
    if (!user) return;
    const [membership] = await tx
      .select({ id: memberships.id, companyId: memberships.companyId, role: memberships.role, status: memberships.status })
      .from(memberships)
      .where(eq(memberships.userId, user.id))
      .limit(1);
    const active = membership?.status === 'active' ? membership : null;
    // like every tracking write of this member, so an upload in flight can't race the close
    if (active) await lockMember(tx, active.id);

    // the device keys go in every case, and the codes about to become one: the account that signed
    // them in is gone
    await tx.delete(sessions).where(eq(sessions.userId, user.id));
    await tx.delete(deviceCodes).where(eq(deviceCodes.userId, user.id));

    if (active?.role === 'owner') {
      const owners = await activeOwnerIds(tx, active.companyId);
      if (!owners.some((id) => id !== active.id)) {
        await tx.update(users).set({ clerkUserId: null }).where(eq(users.id, user.id));
        await audit(tx, {
          companyId: active.companyId,
          actorUserId: null,
          action: 'company.owner_account_deleted',
          targetType: 'company',
          targetId: active.companyId,
          meta: { userId: user.id, membershipId: active.id },
          at: now,
        });
        return;
      }
    }

    if (active) {
      await tx.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.id, active.id));
      const running = await tx
        .select({ id: timeEntries.id, startedAt: timeEntries.startedAt })
        .from(timeEntries)
        .where(and(eq(timeEntries.membershipId, active.id), eq(timeEntries.companyId, active.companyId), isNull(timeEntries.endedAt)));
      for (const entry of running) {
        // the same 24 h clamp as the tracking API; the table requires ended_at > started_at
        const at = Math.max(now.getTime(), entry.startedAt.getTime() + 1000);
        await tx
          .update(timeEntries)
          .set({ endedAt: closingAt(entry.startedAt, new Date(at)) })
          .where(and(eq(timeEntries.id, entry.id), eq(timeEntries.companyId, active.companyId)));
      }
      await tx
        .delete(teamManagers)
        .where(and(eq(teamManagers.membershipId, active.id), eq(teamManagers.companyId, active.companyId)));
    }
    await tx
      .update(users)
      .set({ clerkUserId: null, name: DELETED_NAME, email: deletedEmail(user.id), timezone: null, isSuperAdmin: false })
      .where(eq(users.id, user.id));
    await audit(tx, {
      companyId: membership?.companyId ?? null,
      actorUserId: null,
      action: 'user.account_deleted',
      targetType: 'user',
      targetId: user.id,
      ...(membership ? { meta: { membershipId: membership.id } } : {}),
      at: now,
    });
  });
}
