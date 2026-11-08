import { and, asc, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { resolveSchedule, type Schedule } from '@quart/shared';
import type { Db } from '@/server/db/client';
import { companies, memberships, schedules, teamMembers, teams, users } from '@/server/db/schema';
import { AppError } from '@/server/errors';

/**
 * The schedule that applies to a member (spec 4.4): their own, else the first schedule among
 * their teams (oldest team first, then by id), else the company's. Null when none is set.
 * One query; every row is scoped by `companyId`.
 */
export async function scheduleForMembership(
  db: Db,
  companyId: string,
  membershipId: string,
): Promise<Schedule | null> {
  return (await schedulesForMemberships(db, companyId, [membershipId])).get(membershipId) ?? null;
}

/**
 * `scheduleForMembership` for many members at once: one query whatever their number.
 * Every id asked for is in the map, with null when no schedule applies.
 */
export async function schedulesForMemberships(
  db: Db,
  companyId: string,
  membershipIds: readonly string[],
): Promise<Map<string, Schedule | null>> {
  const result = new Map<string, Schedule | null>();
  if (membershipIds.length === 0) return result;
  const ids = [...new Set(membershipIds)];
  const rows = await db
    .select({
      scope: schedules.scope,
      ownerId: schedules.membershipId,
      teamMemberId: teamMembers.membershipId,
      weekdays: schedules.weekdays,
      startMinute: schedules.startMinute,
      endMinute: schedules.endMinute,
    })
    .from(schedules)
    .leftJoin(teams, and(eq(teams.id, schedules.teamId), eq(teams.companyId, schedules.companyId)))
    // One row per (team schedule, member of that team asked for).
    .leftJoin(
      teamMembers,
      and(
        eq(teamMembers.teamId, schedules.teamId),
        eq(teamMembers.companyId, schedules.companyId),
        inArray(teamMembers.membershipId, ids),
      ),
    )
    .where(
      and(
        eq(schedules.companyId, companyId),
        or(
          and(eq(schedules.scope, 'member'), inArray(schedules.membershipId, ids)),
          and(eq(schedules.scope, 'team'), isNotNull(teamMembers.membershipId)),
          eq(schedules.scope, 'company'),
        ),
      ),
    )
    // Team rows in team order; within a scope, duplicates resolve to the oldest schedule.
    .orderBy(asc(teams.createdAt), asc(teams.id), asc(schedules.createdAt), asc(schedules.id));

  let company: Schedule | null = null;
  const member = new Map<string, Schedule>();
  const byTeam = new Map<string, Schedule[]>();
  for (const r of rows) {
    const { weekdays, startMinute, endMinute } = r;
    const s: Schedule = { weekdays, startMinute, endMinute };
    if (r.scope === 'company') company ??= s;
    else if (r.scope === 'member' && r.ownerId && !member.has(r.ownerId)) member.set(r.ownerId, s);
    else if (r.scope === 'team' && r.teamMemberId) {
      const list = byTeam.get(r.teamMemberId) ?? [];
      list.push(s);
      byTeam.set(r.teamMemberId, list);
    }
  }
  for (const id of ids) {
    result.set(
      id,
      resolveSchedule({ member: member.get(id), teams: byTeam.get(id) ?? [], company }),
    );
  }
  return result;
}

/**
 * The member's own time zone, else the company's (spec 4.4). A membership of another company
 * is `not_found`.
 */
export async function timezoneForMembership(
  db: Db,
  companyId: string,
  membershipId: string,
): Promise<string> {
  const [row] = await db
    .select({ user: users.timezone, company: companies.timezone })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(companies, eq(companies.id, memberships.companyId))
    .where(and(eq(memberships.id, membershipId), eq(memberships.companyId, companyId)))
    .limit(1);
  if (!row) throw new AppError('not_found', 404);
  return row.user ?? row.company;
}
