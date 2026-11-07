import { companies, memberships, users } from '@/server/db/schema';
import type { Db } from '@/server/db/client';
import type { Role } from '@/server/db/schema';

export async function insertCompany(
  db: Db,
  over: Partial<typeof companies.$inferInsert> = {},
): Promise<typeof companies.$inferSelect> {
  const [row] = await db
    .insert(companies)
    .values({ name: 'Acme', timezone: 'Africa/Tunis', ...over })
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
