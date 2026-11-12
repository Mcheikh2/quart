/**
 * Seller accounts (spec §5.1): a `users` row with `is_super_admin` and no membership, made from
 * the command line (`pnpm --filter @quart/web superadmin:create`), never through the web.
 */
import { eq } from 'drizzle-orm';
import { audit } from '@/server/audit';
import { hashPassword } from '@/server/auth/password';
import { normalizeEmail } from '@/server/auth/sessions';
import { MIN_PASSWORD_LENGTH } from '@/server/companies';
import type { Db } from '@/server/db/client';
import { users } from '@/server/db/schema';
import { isValidEmail } from '@/server/email';
import { AppError } from '@/server/errors';

/** Postgres' unique_violation, however the driver wraps it. */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    if ((e as { code?: unknown }).code === '23505') return true;
  }
  return false;
}

/**
 * A new super-admin. The email may not belong to anyone else, seller or customer (409
 * `email_taken`); the password follows the customer rule (`MIN_PASSWORD_LENGTH`). Two-step
 * sign-in is set up at the first sign-in. Audited as `admin.account_created`, with no actor (the
 * command line has none) and the address only.
 */
export async function createSuperAdmin(
  db: Db,
  input: { email: string; name: string; password: string },
): Promise<{ userId: string }> {
  const email = normalizeEmail(input.email);
  const name = input.name.trim();
  if (!isValidEmail(email) || !name || input.password.length < MIN_PASSWORD_LENGTH) {
    throw new AppError('validation', 422);
  }
  const passwordHash = await hashPassword(input.password);
  try {
    return await db.transaction(async (tx) => {
      const [taken] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (taken) throw new AppError('email_taken', 409);
      const [user] = await tx
        .insert(users)
        .values({ email, name, passwordHash, isSuperAdmin: true })
        .returning({ id: users.id });
      await audit(tx as unknown as Db, {
        companyId: null,
        actorUserId: null,
        action: 'admin.account_created',
        targetType: 'user',
        targetId: user!.id,
        meta: { email },
      });
      return { userId: user!.id };
    });
  } catch (err) {
    // the same address made at the same moment by another run
    if (isUniqueViolation(err)) throw new AppError('email_taken', 409);
    throw err;
  }
}
