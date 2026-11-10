/**
 * What a company status change does to work in progress (spec §5.3a). The seller's console calls
 * it after checking that the actor is a super-admin; nothing here checks permissions.
 */
import { asc, and, eq, isNull } from 'drizzle-orm';
import { audit } from '@/server/audit';
import type { Db } from '@/server/db/client';
import { COMPANY_STATUSES, companies, memberships, timeEntries, type CompanyStatus } from '@/server/db/schema';
import { AppError } from '@/server/errors';
import { closingAt, lockMember } from '@/server/time-entries';

/** The statuses that stop tracking: the company's running entries close when it enters one. */
const FREEZING: readonly CompanyStatus[] = ['read_only', 'suspended'];

/**
 * Sets the company's status, in one transaction:
 * - the status and `status_changed_at = now`, on every change (the seller's panel shows it).
 * - `frozen_since`, the instant the frozen rule reads: `now` when the company stops being active,
 *   kept when it moves between read-only and suspended, null when it is active again. While it
 *   is frozen, tracking writes are refused except stops and work that ended by then
 *   (`frozenAllows` in tracking.ts): an offline laptop's earlier work still arrives, but work
 *   done after the first freeze doesn't, even when it arrives before a later read-only →
 *   suspended change.
 * - entering `read_only` or `suspended` closes every running entry of the company at `now`
 *   (24 h after its start at most, as every close), marked `status`: the device may still say
 *   once that the person stopped earlier (tracking.ts `settleServerClose`). Leaving them reopens
 *   nothing.
 * - an audit row `company.status_changed`, with `{ from, to, closedEntries }`: counts, no people.
 * Setting the status the company already has does nothing, and writes no audit row.
 *
 * Races with tracking writes: the company row is locked first (serialising status changes), then
 * every member's tracking lock, in id order, before any entry is closed. A write that read the
 * old status under its member's lock has committed by then, so the change sees and closes the
 * timer it started; a write after the change waits for it and reads the new status
 * (tracking.ts `companyStateNow`).
 */
export async function setCompanyStatus(
  db: Db,
  input: { companyId: string; status: CompanyStatus; actorUserId: string; now: Date },
): Promise<void> {
  const { companyId, status, actorUserId, now } = input;
  if (!COMPANY_STATUSES.includes(status)) throw new AppError('validation', 422);
  await db.transaction(async (tx) => {
    // No key update: tracking writes still take their foreign-key share lock on this row meanwhile.
    const [company] = await tx
      .select({ status: companies.status, frozenSince: companies.frozenSince })
      .from(companies)
      .where(eq(companies.id, companyId))
      .for('no key update');
    if (!company) throw new AppError('not_found', 404);
    if (company.status === status) return;

    const freezes = FREEZING.includes(status);
    const wasFrozen = FREEZING.includes(company.status);
    const frozenSince = !freezes ? null : wasFrozen ? company.frozenSince : now;
    await tx
      .update(companies)
      .set({ status, statusChangedAt: now, frozenSince })
      .where(eq(companies.id, companyId));
    const closedEntries = freezes ? await closeRunningEntries(tx, companyId, now) : 0;
    await audit(tx, {
      companyId,
      actorUserId,
      action: 'company.status_changed',
      targetType: 'company',
      targetId: companyId,
      meta: { from: company.status, to: status, closedEntries },
    });
  });
}

/** Closes the company's running entries at `now`, under every member's tracking lock. */
async function closeRunningEntries(tx: Db, companyId: string, now: Date): Promise<number> {
  const members = await tx
    .select({ id: memberships.id })
    .from(memberships)
    .where(eq(memberships.companyId, companyId))
    .orderBy(asc(memberships.id));
  for (const m of members) await lockMember(tx, m.id);

  const running = await tx
    .select({ id: timeEntries.id, startedAt: timeEntries.startedAt })
    .from(timeEntries)
    .where(and(eq(timeEntries.companyId, companyId), isNull(timeEntries.endedAt)));
  for (const entry of running) {
    // A timer started a little ahead of our clock still ends after its start, as on deactivation
    // (time_entries_end_after_start).
    const at = Math.max(now.getTime(), entry.startedAt.getTime() + 1000);
    await tx
      .update(timeEntries)
      .set({ endedAt: closingAt(entry.startedAt, new Date(at)), closedReason: 'status' })
      .where(and(eq(timeEntries.id, entry.id), eq(timeEntries.companyId, companyId)));
  }
  return running.length;
}
