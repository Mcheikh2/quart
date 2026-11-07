import { and, asc, eq, isNotNull, or } from 'drizzle-orm';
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
  const rows = await db
    .select({
      scope: schedules.scope,
      weekdays: schedules.weekdays,
      startMinute: schedules.startMinute,
      endMinute: schedules.endMinute,
    })
    .from(schedules)
    .leftJoin(teams, and(eq(teams.id, schedules.teamId), eq(teams.companyId, schedules.companyId)))
    .leftJoin(
      teamMembers,
      and(
        eq(teamMembers.teamId, schedules.teamId),
        eq(teamMembers.companyId, schedules.companyId),
        eq(teamMembers.membershipId, membershipId),
      ),
    )
    .where(
      and(
        eq(schedules.companyId, companyId),
        or(
          and(eq(schedules.scope, 'member'), eq(schedules.membershipId, membershipId)),
          and(eq(schedules.scope, 'team'), isNotNull(teamMembers.membershipId)),
          eq(schedules.scope, 'company'),
        ),
      ),
    )
    // Team rows in team order; within a scope, duplicates resolve to the oldest schedule.
    .orderBy(asc(teams.createdAt), asc(teams.id), asc(schedules.createdAt), asc(schedules.id));

  const toSchedule = (r: (typeof rows)[number] | undefined): Schedule | null =>
    r ? { weekdays: r.weekdays, startMinute: r.startMinute, endMinute: r.endMinute } : null;
  return resolveSchedule({
    member: toSchedule(rows.find((r) => r.scope === 'member')),
    teams: rows.filter((r) => r.scope === 'team').map((r) => toSchedule(r)!),
    company: toSchedule(rows.find((r) => r.scope === 'company')),
  });
}

/** The member's own time zone, else the company's (spec 4.4). */
export async function timezoneForMembership(db: Db, membershipId: string): Promise<string> {
  const [row] = await db
    .select({ user: users.timezone, company: companies.timezone })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .innerJoin(companies, eq(companies.id, memberships.companyId))
    .where(eq(memberships.id, membershipId))
    .limit(1);
  if (!row) throw new AppError('not_found', 404);
  return row.user ?? row.company;
}
