import { companies, memberships, teamManagers, teamMembers, teams, users } from '@/server/db/schema';
import type { Viewer } from '@/server/auth/viewer';
import { TRIAL_DAYS } from '@/server/companies';
import type { Db } from '@/server/db/client';
import type { Role } from '@/server/db/schema';

const DAY_MS = 86_400_000;

/** When a trial started at `now` ends: TRIAL_DAYS × 24 h, as signUpCompany sets it. */
export const trialEndFrom = (now: Date): Date => new Date(now.getTime() + TRIAL_DAYS * DAY_MS);

/**
 * A company as sign-up makes it, unless overridden: `active` on the trial plan, ending 14 days
 * from now, with no seat cap. A trial needs its end date (companies_trial_has_end).
 */
export async function insertCompany(
  db: Db,
  over: Partial<typeof companies.$inferInsert> = {},
): Promise<typeof companies.$inferSelect> {
  const [row] = await db
    .insert(companies)
    .values({ name: 'Acme', timezone: 'Africa/Tunis', trialEndsAt: trialEndFrom(new Date()), ...over })
    .returning();
  return row!;
}

export async function insertUser(
  db: Db,
  over: Partial<typeof users.$inferInsert> = {},
): Promise<typeof users.$inferSelect> {
  const [row] = await db
    .insert(users)
    .values({
      email: `u${Math.random().toString(36).slice(2)}@example.com`,
      passwordHash: 'x',
      name: 'Test User',
      ...over,
    })
    .returning();
  return row!;
}

export async function insertMembership(
  db: Db,
  companyId: string,
  userId: string,
  role: Role = 'employee',
  status: 'active' | 'deactivated' = 'active',
): Promise<typeof memberships.$inferSelect> {
  const [row] = await db.insert(memberships).values({ companyId, userId, role, status }).returning();
  return row!;
}

export async function insertTeam(
  db: Db,
  companyId: string,
  name: string,
): Promise<typeof teams.$inferSelect> {
  const [row] = await db.insert(teams).values({ companyId, name }).returning();
  return row!;
}

export async function addTeamMember(
  db: Db,
  team: { id: string; companyId: string },
  membershipId: string,
): Promise<void> {
  await db.insert(teamMembers).values({ teamId: team.id, membershipId, companyId: team.companyId });
}

export async function addTeamManager(
  db: Db,
  team: { id: string; companyId: string },
  membershipId: string,
): Promise<void> {
  await db.insert(teamManagers).values({ teamId: team.id, membershipId, companyId: team.companyId });
}

export function viewerFor(
  membership: typeof memberships.$inferSelect,
  over: Partial<Viewer> = {},
): Viewer {
  return {
    userId: membership.userId,
    name: 'Test User',
    locale: 'en',
    timezone: 'Africa/Tunis',
    isSuperAdmin: false,
    membershipId: membership.id,
    companyId: membership.companyId,
    role: membership.role,
    companyStatus: 'active',
    companyStatusChangedAt: null,
    ...over,
  };
}
