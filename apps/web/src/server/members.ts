import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Viewer } from '@/server/auth/viewer';
import { audit } from '@/server/audit';
import type { Db } from '@/server/db/client';
import {
  auditLog,
  memberships,
  sessions,
  teamManagers,
  teamMembers,
  teams,
  timeEntries,
  users,
  type Role,
} from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { assertCan } from '@/server/permissions';
import { closingAt, lockMember } from '@/server/time-entries';

/** Locks the company's active owners so concurrent demotions cannot both pass the last-owner check. */
async function activeOwnerIds(tx: Db, companyId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: memberships.id })
    .from(memberships)
    .where(
      and(
        eq(memberships.companyId, companyId),
        eq(memberships.role, 'owner'),
        eq(memberships.status, 'active'),
      ),
    )
    .orderBy(memberships.id)
    .for('update');
  return rows.map((r) => r.id);
}

async function loadTarget(tx: Db, viewer: Viewer, membershipId: string) {
  const [target] = await tx
    .select()
    .from(memberships)
    .where(and(eq(memberships.id, membershipId), eq(memberships.companyId, viewer.companyId)));
  if (!target) throw new AppError('forbidden', 403);
  return target;
}

export async function changeRole(
  db: Db,
  viewer: Viewer,
  membershipId: string,
  role: Role,
): Promise<void> {
  await assertCan(db, viewer, 'people.manage', membershipId);
  await db.transaction(async (tx) => {
    const target = await loadTarget(tx, viewer, membershipId);
    // Only an owner may grant or remove `owner`, or touch an owner.
    if ((target.role === 'owner' || role === 'owner') && viewer.role !== 'owner') {
      throw new AppError('forbidden', 403);
    }
    if (target.role === role) return;
    if (target.role === 'owner' && target.status === 'active') {
      const owners = await activeOwnerIds(tx, viewer.companyId);
      if (!owners.some((id) => id !== target.id)) throw new AppError('last_owner', 409);
    }
    await tx.update(memberships).set({ role }).where(eq(memberships.id, target.id));
    if (role === 'employee') {
      await tx
        .delete(teamManagers)
        .where(
          and(eq(teamManagers.membershipId, target.id), eq(teamManagers.companyId, viewer.companyId)),
        );
    }
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'member.role_changed',
      targetType: 'membership',
      targetId: target.id,
      meta: { from: target.role, to: role },
    });
  });
}

export async function deactivateMember(
  db: Db,
  viewer: Viewer,
  membershipId: string,
  now: Date,
): Promise<void> {
  await assertCan(db, viewer, 'people.manage', membershipId);
  if (membershipId === viewer.membershipId) throw new AppError('validation', 422);
  await db.transaction(async (tx) => {
    // First, like every tracking write of this member, so an upload in flight can't race the close.
    await lockMember(tx, membershipId);
    const target = await loadTarget(tx, viewer, membershipId);
    if (target.status === 'deactivated') return;
    if (target.role === 'owner') {
      if (viewer.role !== 'owner') throw new AppError('forbidden', 403);
      const owners = await activeOwnerIds(tx, viewer.companyId);
      if (!owners.some((id) => id !== target.id)) throw new AppError('last_owner', 409);
    }
    await tx.update(memberships).set({ status: 'deactivated' }).where(eq(memberships.id, target.id));
    await tx.delete(sessions).where(eq(sessions.userId, target.userId));
    const running = await tx
      .select({ id: timeEntries.id, startedAt: timeEntries.startedAt })
      .from(timeEntries)
      .where(
        and(
          eq(timeEntries.membershipId, target.id),
          eq(timeEntries.companyId, viewer.companyId),
          isNull(timeEntries.endedAt),
        ),
      );
    for (const entry of running) {
      // The same 24 h clamp as the tracking API; the table requires ended_at > started_at.
      const at = Math.max(now.getTime(), entry.startedAt.getTime() + 1000);
      const endedAt = closingAt(entry.startedAt, new Date(at));
      await tx
        .update(timeEntries)
        .set({ endedAt })
        .where(and(eq(timeEntries.id, entry.id), eq(timeEntries.companyId, viewer.companyId)));
    }
    await tx
      .delete(teamManagers)
      .where(
        and(eq(teamManagers.membershipId, target.id), eq(teamManagers.companyId, viewer.companyId)),
      );
    await audit(tx, {
      companyId: viewer.companyId,
      actorUserId: viewer.userId,
      action: 'member.deactivated',
      targetType: 'membership',
      targetId: target.id,
    });
  });
}

export async function listMembers(
  db: Db,
  viewer: Viewer,
): Promise<
  Array<{
    membershipId: string;
    name: string;
    email: string;
    role: Role;
    status: 'active' | 'deactivated';
    teams: string[];
  }>
> {
  await assertCan(db, viewer, 'people.manage');
  const people = await db
    .select({
      membershipId: memberships.id,
      name: users.name,
      email: users.email,
      role: memberships.role,
      status: memberships.status,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.companyId, viewer.companyId))
    .orderBy(asc(users.name));
  const links = await db
    .select({ membershipId: teamMembers.membershipId, name: teams.name })
    .from(teamMembers)
    .innerJoin(teams, and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)))
    .where(eq(teamMembers.companyId, viewer.companyId));
  const byMember = new Map<string, string[]>();
  for (const l of links) byMember.set(l.membershipId, [...(byMember.get(l.membershipId) ?? []), l.name]);
  return people.map((p) => ({
    ...p,
    teams: (byMember.get(p.membershipId) ?? []).sort((a, b) => a.localeCompare(b)),
  }));
}

/** When each deactivated member was deactivated, from the audit log. Requires people.manage. */
export async function listDeactivationDates(db: Db, viewer: Viewer): Promise<Map<string, Date>> {
  await assertCan(db, viewer, 'people.manage');
  const rows = await db
    .select({ targetId: auditLog.targetId, createdAt: auditLog.createdAt })
    .from(auditLog)
    .where(and(eq(auditLog.companyId, viewer.companyId), eq(auditLog.action, 'member.deactivated')))
    .orderBy(asc(auditLog.createdAt));
  const out = new Map<string, Date>();
  for (const r of rows) if (r.targetId) out.set(r.targetId, r.createdAt); // the latest one wins
  return out;
}
