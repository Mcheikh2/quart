import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import { t, type Locale } from '@quart/shared';
import { audit } from '@/server/audit';
import { hashPassword } from '@/server/auth/password';
import { hashToken, normalizeEmail } from '@/server/auth/sessions';
import type { Viewer } from '@/server/auth/viewer';
import { isValidEmail, MIN_PASSWORD_LENGTH } from '@/server/companies';
import type { Db } from '@/server/db/client';
import { companies, invites, memberships, users, type Role } from '@/server/db/schema';
import { AppError } from '@/server/errors';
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
        throw new AppError('seat_limit', 409, { used: usage.used, seats: usage.seats });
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
      if (err instanceof AppError && err.code === 'seat_limit') {
        // After the rollback, so the refusal stays on record. Counts only, never the address.
        await audit(db, {
          companyId: viewer.companyId,
          actorUserId: viewer.userId,
          action: 'invite.seat_limit_refused',
          targetType: 'company',
          targetId: viewer.companyId,
          meta: { seats: err.details!.seats, used: err.details!.used },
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

export async function acceptInvite(
  db: Db,
  input: { token: string; name: string; password: string; locale: Locale; now: Date },
): Promise<{ userId: string; membershipId: string }> {
  const name = input.name.trim();
  if (!name) throw new AppError('validation', 422);
  if (input.password.length < MIN_PASSWORD_LENGTH) throw new AppError('validation', 422);

  const [invite] = await db
    .select()
    .from(invites)
    .where(eq(invites.tokenHash, hashToken(input.token)))
    .limit(1);
  if (!invite) throw new AppError('not_found', 404);
  if (invite.acceptedAt) throw new AppError('invite_used', 409);
  if (invite.expiresAt.getTime() <= input.now.getTime()) throw new AppError('invite_expired', 409);

  const passwordHash = await hashPassword(input.password);

  return db.transaction(async (tx) => {
    const email = normalizeEmail(invite.email);
    const [existing] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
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
      .values({ email, passwordHash, name, locale: input.locale })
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
    .where(eq(invites.tokenHash, hashToken(token)))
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
