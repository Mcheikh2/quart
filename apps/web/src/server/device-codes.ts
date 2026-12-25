/**
 * The single-use codes of a sign-in through the browser (the Rust desktop's design §4, RFC 7636).
 * Someone signed in on the web approves a computer on `/connect`, which makes a code; the app on
 * that computer trades it for a device key, with the secret (`verifier`) whose SHA-256 (`challenge`)
 * it opened the page with. A code alone is worth nothing. Neither it nor the secret is ever stored
 * or logged.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { eq, lte } from 'drizzle-orm';
import type { DeviceCodeRequest, DeviceInfo, DeviceLoginResponse, Platform } from '@quart/shared';
import { hashToken } from '@/server/auth/sessions';
import type { Db } from '@/server/db/client';
import { deviceCodes } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { issueDeviceKey } from '@/server/tracking';

/** The app trades the code within a second or two of the click. */
export const DEVICE_CODE_MS = 2 * 60_000;

/** A code for `userId` to connect this computer, good once and for two minutes. */
export async function createDeviceCode(
  db: Db,
  userId: string,
  computer: DeviceInfo & { challenge: string },
  now: Date,
): Promise<string> {
  await db.delete(deviceCodes).where(lte(deviceCodes.expiresAt, now));
  const code = randomBytes(32).toString('base64url');
  await db.insert(deviceCodes).values({
    userId,
    codeHash: hashToken(code),
    challenge: computer.challenge,
    deviceName: computer.deviceName,
    platform: computer.platform,
    expiresAt: new Date(now.getTime() + DEVICE_CODE_MS),
  });
  return code;
}

/** Whether `verifier` is the secret `challenge` was made from. */
function opens(challenge: string, verifier: string): boolean {
  const made = Buffer.from(createHash('sha256').update(verifier).digest('base64url'));
  const kept = Buffer.from(challenge);
  return made.length === kept.length && timingSafeEqual(made, kept);
}

/**
 * The device key a code is good for. Reading the code deletes it, so it is spent by any try, two at
 * once included, and before anything about it is checked. `issueDeviceKey` checks the account as it
 * is now: it may have been deactivated, or its company suspended, since the click.
 */
export async function exchangeDeviceCode(db: Db, input: DeviceCodeRequest, now: Date): Promise<DeviceLoginResponse> {
  const [approved] = await db
    .delete(deviceCodes)
    .where(eq(deviceCodes.codeHash, hashToken(input.code)))
    .returning();
  if (!approved || approved.expiresAt.getTime() <= now.getTime() || !opens(approved.challenge, input.verifier)) {
    throw new AppError('unauthorized', 401);
  }
  const { userId, deviceName, platform } = approved;
  return issueDeviceKey(db, userId, { deviceName, platform: platform as Platform }, now);
}
