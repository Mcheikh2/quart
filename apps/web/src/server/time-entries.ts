/**
 * Rules every writer of `time_entries` shares: the tracking API, deactivation, and later the
 * timesheets of Plan 4.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '@/server/db/client';

/** No entry is longer than this. */
export const MAX_ENTRY_MS = 24 * 3_600_000;

/** Where closing a running entry ends it: at `at`, but never more than 24 h after its start. */
export function closingAt(startedAt: Date, at: Date): Date {
  return new Date(Math.min(at.getTime(), startedAt.getTime() + MAX_ENTRY_MS));
}

/**
 * Serialises one member's writes to their entries and blocks (timer switches, overlap checks,
 * block uploads, deactivation) until the end of the transaction `tx`. Take it first.
 */
export async function lockMember(tx: Db, membershipId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'tracking:' + membershipId}))`);
}
