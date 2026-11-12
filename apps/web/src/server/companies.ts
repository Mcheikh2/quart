import { eq } from 'drizzle-orm';
import { IANAZone } from 'luxon';
import type { Locale } from '@quart/shared';
import { audit } from '@/server/audit';
import { normalizeEmail } from '@/server/auth/sessions';
import type { Db } from '@/server/db/client';
import { companies, memberships, schedules, users } from '@/server/db/schema';
import { isValidEmail } from '@/server/email';
import { AppError } from '@/server/errors';

export { isValidEmail };

export const TRIAL_DAYS = 14;
const DAY_MS = 86_400_000;

export interface SignUpInput {
  companyName: string;
  ownerName: string;
  email: string;
  /**
   * The Clerk user who signs up (their password, address check and session are Clerk's). Without
   * one, the user stays unlinked until a Clerk user with this verified address signs in.
   */
  clerkUserId?: string | null;
  locale: Locale;
  timezone: string;
  now: Date;
}

export async function signUpCompany(
  db: Db,
  input: SignUpInput,
): Promise<{ companyId: string; userId: string; membershipId: string }> {
  const companyName = input.companyName.trim();
  const ownerName = input.ownerName.trim();
  const email = normalizeEmail(input.email);
  if (!companyName || !ownerName) throw new AppError('validation', 422);
  if (!isValidEmail(email)) throw new AppError('validation', 422);
  if (!IANAZone.isValidZone(input.timezone)) throw new AppError('validation', 422);

  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (existing) throw new AppError('email_taken', 409);

    const [company] = await tx
      .insert(companies)
      .values({
        name: companyName,
        timezone: input.timezone,
        // the trial is the plan; seats stay null (unlimited) until the seller sets a cap
        status: 'active',
        plan: 'trial',
        trialEndsAt: new Date(input.now.getTime() + TRIAL_DAYS * DAY_MS),
      })
      .returning({ id: companies.id });
    const [user] = await tx
      .insert(users)
      .values({ email, clerkUserId: input.clerkUserId ?? null, name: ownerName, locale: input.locale })
      .returning({ id: users.id });
    const [membership] = await tx
      .insert(memberships)
      .values({ companyId: company!.id, userId: user!.id, role: 'owner' })
      .returning({ id: memberships.id });
    await tx.insert(schedules).values({
      companyId: company!.id,
      scope: 'company',
      weekdays: [1, 2, 3, 4, 5],
      startMinute: 540,
      endMinute: 1080,
    });
    await audit(tx as unknown as Db, {
      companyId: company!.id,
      actorUserId: user!.id,
      action: 'company.signed_up',
      targetType: 'company',
      targetId: company!.id,
    });
    return { companyId: company!.id, userId: user!.id, membershipId: membership!.id };
  });
}

/** The company's display name ('' for an unknown id). */
export async function companyName(db: Db, companyId: string): Promise<string> {
  const [row] = await db
    .select({ name: companies.name })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  return row?.name ?? '';
}
