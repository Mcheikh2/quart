/**
 * Rules every writer of `time_entries` shares: the tracking API, deactivation, and later the
 * timesheets of Plan 4.
 */
import { sql } from 'drizzle-orm';
import type { EntryDto } from '@quart/shared';
import type { Db } from '@/server/db/client';
import type { TimeEntry } from '@/server/db/schema';

/** No entry is longer than this. */
export const MAX_ENTRY_MS = 24 * 3_600_000;

/** Where closing a running entry ends it: at `at`, but never more than 24 h after its start. */
export function closingAt(startedAt: Date, at: Date): Date {
  return new Date(Math.min(at.getTime(), startedAt.getTime() + MAX_ENTRY_MS));
}

/** An entry as the device API answers it. */
export function entryDto(row: TimeEntry): EntryDto {
  return {
    id: row.id,
    projectId: row.projectId,
    taskId: row.taskId,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    source: row.source,
    workDay: row.workDay,
  };
}

/**
 * Serialises one member's writes to their entries and blocks (timer switches, overlap checks,
 * block uploads, deactivation) until the end of the transaction `tx`. Take it first.
 */
export async function lockMember(tx: Db, membershipId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${'tracking:' + membershipId}))`);
}
