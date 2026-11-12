import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull, type SQL } from 'drizzle-orm';
import { t, type Locale } from '@quart/shared';
import { audit } from '@/server/audit';
import type { ClerkUserInfo } from '@/server/auth/clerk-types';
import { hashToken, normalizeEmail } from '@/server/auth/sessions';
import type { Viewer } from '@/server/auth/viewer';
import { isValidEmail } from '@/server/companies';
import type { Db } from '@/server/db/client';
import { companies, invites, memberships, users, type Role } from '@/server/db/schema';
import { AppError, SeatLimitError } from '@/server/errors';
import { APP_URL, sendMail } from '@/server/mailer';
import { assertCan } from '@/server/permissions';
import { seatUsage } from '@/server/seats';

export const INVITE_DAYS = 7;
const DAY_MS = 86_400_000;
const INVITABLE_ROLES: readonly string[] = ['admin', 'manager', 'employee'];

export async function createInvite(
  db: Db,
  viewer: Viewer,
  input: { email: string; role: 'admin' | 'manager' | 'employee'; now: Date },
): Promise<{ inviteId: string; token: string; url: string }> {
  await assertCan(db, viewer, 'people.manage');
  const email = normalizeEmail(input.email);
  if (!isValidEmail(email)) throw new AppError('validation', 422);
  if (!INVITABLE_ROLES.includes(input.role)) throw new AppError('validation', 422);

  const [member] = await db
    .select({ id: memberships.id })
    .from(users)
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .where(and(eq(users.email, email), eq(memberships.companyId, viewer.companyId)))
    .limit(1);
  if (member) throw new AppError('already_member', 409);

  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(input.now.getTime() + INVITE_DAYS * DAY_MS);

  const { inviteId, companyName } = await db
    .transaction(async (tx) => {
      // Invites for one company queue on its row, so each one counts the seats the one before it
      // took: two invites at the last seat can't both pass.
      const [company] = await tx
        .select({ name: companies.name })
        .from(companies)
        .where(eq(companies.id, viewer.companyId))
        .for('update');
      if (!company) throw new AppError('not_found', 404);
      const usage = await seatUsage(tx as unknown as Db, viewer.companyId, input.now);

      // Re-inviting replaces the pending invite: the old row is deleted so its link stops working.
      const replaced = await tx
        .delete(invites)
        .where(
          and(
            eq(invites.companyId, viewer.companyId),
            eq(invites.email, email),
            isNull(invites.acceptedAt),
          ),
        )
        .returning({ expiresAt: invites.expiresAt });
      // A new link for a still-pending invite takes no new seat, so the limit never refuses it,
      // even when the seller has set seats below use. An expired one held no seat: it counts.
      const reissue = replaced.some((r) => r.expiresAt > input.now);
      if (usage.seats !== null && !reissue && usage.used >= usage.seats) {
        // Thrown inside, so the delete above rolls back and the earlier invite stays as it was.
        throw new SeatLimitError(usage.used, usage.seats);
      }

      const [row] = await tx
        .insert(invites)
        .values({
          companyId: viewer.companyId,
          email,
          role: input.role,
          tokenHash: hashToken(token),
          invitedByUserId: viewer.userId,
          expiresAt,
        })
        .returning({ id: invites.id });
      await audit(tx as unknown as Db, {
        companyId: viewer.companyId,
        actorUserId: viewer.userId,
        action: 'invite.created',
        targetType: 'invite',
        targetId: row!.id,
        meta: { email, role: input.role },
      });
      return { inviteId: row!.id, companyName: company.name };
    })
    .catch(async (err: unknown) => {
      if (err instanceof SeatLimitError) {
        // After the rollback, so the refusal stays on record. Counts only, never the address.
        await audit(db, {
          companyId: viewer.companyId,
          actorUserId: viewer.userId,
          action: 'invite.seat_limit_refused',
          targetType: 'company',
          targetId: viewer.companyId,
          meta: { seats: err.details.seats, used: err.details.used },
        });
      }
      throw err;
    });

  const url = `${APP_URL}/invite/${token}`;
  const vars = { inviter: viewer.name, company: companyName, url, days: INVITE_DAYS };
  await sendMail({
    to: email,
    subject: t(viewer.locale, 'invite.subject', vars),
    text: t(viewer.locale, 'invite.body', vars),
  });
  return { inviteId, token, url };
}

/** Invites not yet accepted and not expired, newest first. Only a hash is stored, so there is no link. */
export async function listPendingInvites(
  db: Db,
  viewer: Viewer,
  now: Date,
): Promise<Array<{ id: string; email: string; role: Role; createdAt: Date; expiresAt: Date }>> {
  await assertCan(db, viewer, 'people.manage');
  return db
    .select({
      id: invites.id,
      email: invites.email,
      role: invites.role,
      createdAt: invites.createdAt,
      expiresAt: invites.expiresAt,
    })
    .from(invites)
    .where(
      and(
        eq(invites.companyId, viewer.companyId),
        isNull(invites.acceptedAt),
        gt(invites.expiresAt, now),
      ),
    )
    .orderBy(desc(invites.createdAt), desc(invites.id));
}

/** An invite named by its link's token, or (a signed-in account's pending invite) by its id. */
export type InviteRef = { token: string } | { inviteId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isUniqueViolation = (err: unknown) =>
  (err as { code?: unknown } | null)?.code === '23505' ||
  (err as { cause?: { code?: unknown } } | null)?.cause?.code === '23505';

/**
 * Accepts an invite for the Clerk user `clerkUser` (Plan 3C; spec §5.1). Only
 * the invited address counts: the Clerk account's primary address must be VERIFIED and, once
 * normalised, equal to the invite's (`email_unverified`, `invite_wrong_email`), so holding the
 * link is not enough, and an address changed in Clerk after the invite no longer matches. One
 * company per person: a Clerk account already linked to a Quart user, or an address another Quart
 * user holds, is refused (`already_member`, `email_taken`), never a database error.
 */
export async function acceptInvite(
  db: Db,
  input: InviteRef & { name: string; clerkUser: ClerkUserInfo; locale: Locale; now: Date },
): Promise<{ userId: string; membershipId: string }> {
  const name = input.name.trim();
  if (!name) throw new AppError('validation', 422);

  let invite: typeof invites.$inferSelect | undefined;
  if ('token' in input) {
    [invite] = await db.select().from(invites).where(eq(invites.tokenHash, hashToken(input.token))).limit(1);
  } else if (UUID.test(input.inviteId)) {
    [invite] = await db.select().from(invites).where(eq(invites.id, input.inviteId)).limit(1);
  }
  if (!invite) throw new AppError('not_found', 404);
  if (invite.acceptedAt) throw new AppError('invite_used', 409);
  if (invite.expiresAt.getTime() <= input.now.getTime()) throw new AppError('invite_expired', 409);

  const { clerkUser } = input;
  if (!clerkUser.emailVerified || !clerkUser.primaryEmail) throw new AppError('email_unverified', 403);
  const email = normalizeEmail(invite.email);
  if (normalizeEmail(clerkUser.primaryEmail) !== email) throw new AppError('invite_wrong_email', 403);

  const linkedTo = async (q: Pick<Db, 'select'>) =>
    (await q.select({ id: users.id }).from(users).where(eq(users.clerkUserId, clerkUser.id)).limit(1))[0];

  try {
    return await db.transaction(async (tx) => {
      if (await linkedTo(tx as unknown as Db)) throw new AppError('already_member', 409);
      const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (existing) throw new AppError('email_taken', 409);

      // Conditional update guards against two concurrent accepts of the same invite.
      const claimed = await tx
        .update(invites)
        .set({ acceptedAt: input.now })
        .where(and(eq(invites.id, invite.id), isNull(invites.acceptedAt)))
        .returning({ id: invites.id });
      if (claimed.length === 0) throw new AppError('invite_used', 409);

      const [user] = await tx
        .insert(users)
        .values({ email, clerkUserId: clerkUser.id, name, locale: input.locale })
        .returning({ id: users.id });
      const [membership] = await tx
        .insert(memberships)
        .values({ companyId: invite.companyId, userId: user!.id, role: invite.role })
        .returning({ id: memberships.id });
      await audit(tx as unknown as Db, {
        companyId: invite.companyId,
        actorUserId: user!.id,
        action: 'invite.accepted',
        targetType: 'invite',
        targetId: invite.id,
      });
      return { userId: user!.id, membershipId: membership!.id };
    });
  } catch (err) {
    // A concurrent request linked this Clerk account, or took the address, first.
    if (!isUniqueViolation(err)) throw err;
    throw (await linkedTo(db)) ? new AppError('already_member', 409) : new AppError('email_taken', 409);
  }
}

export type InvitePreview =
  | {
      state: 'valid';
      companyName: string;
      inviterName: string;
      email: string;
      role: Role;
      expiresAt: Date;
    }
  | { state: 'expired'; companyName: string; inviterName: string; expiresAt: Date; timezone: string }
  | { state: 'used'; companyName: string }
  | { state: 'missing' };

/** What the accept-invite page shows for a link. Looks the invite up by its token hash only. */
export async function previewInvite(db: Db, token: string, now: Date): Promise<InvitePreview> {
  if (!token) return { state: 'missing' };
  return previewWhere(db, eq(invites.tokenHash, hashToken(token)), now);
}

/** The address an invite was sent to (normalised), or null for an unknown one. */
export async function invitedAddress(db: Db, ref: InviteRef): Promise<string | null> {
  const where =
    'token' in ref ? eq(invites.tokenHash, hashToken(ref.token)) : UUID.test(ref.inviteId) ? eq(invites.id, ref.inviteId) : null;
  if (!where) return null;
  const [row] = await db.select({ email: invites.email }).from(invites).where(where).limit(1);
  return row?.email ?? null;
}

/** `previewInvite`, for a signed-in account's pending invite (`resolveClerkUser`'s `pendingInvite`). */
export async function previewInviteById(db: Db, inviteId: string, now: Date): Promise<InvitePreview> {
  if (!UUID.test(inviteId)) return { state: 'missing' };
  return previewWhere(db, eq(invites.id, inviteId), now);
}

async function previewWhere(db: Db, where: SQL, now: Date): Promise<InvitePreview> {
  const [row] = await db
    .select({
      companyName: companies.name,
      timezone: companies.timezone,
      inviterName: users.name,
      email: invites.email,
      role: invites.role,
      expiresAt: invites.expiresAt,
      acceptedAt: invites.acceptedAt,
    })
    .from(invites)
    .innerJoin(companies, eq(companies.id, invites.companyId))
    .innerJoin(users, eq(users.id, invites.invitedByUserId))
    .where(where)
    .limit(1);
  if (!row) return { state: 'missing' };
  if (row.acceptedAt) return { state: 'used', companyName: row.companyName };
  if (row.expiresAt.getTime() <= now.getTime()) {
    return {
      state: 'expired',
      companyName: row.companyName,
      inviterName: row.inviterName,
      expiresAt: row.expiresAt,
      timezone: row.timezone,
    };
  }
  return {
    state: 'valid',
    companyName: row.companyName,
    inviterName: row.inviterName,
    email: row.email,
    role: row.role,
    expiresAt: row.expiresAt,
  };
}
