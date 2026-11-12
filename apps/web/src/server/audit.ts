import type { Db } from '@/server/db/client';
import { auditLog } from '@/server/db/schema';

export interface AuditEntry {
  companyId: string | null;
  /** null for a failed seller sign-in with an address that is no seller's, and for a seller account
   * made from the command line */
  actorUserId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  meta?: object;
  /** When it happened, if not now (the seller sign-in passes its `now`, which its lock counts by). */
  at?: Date;
}

/** `db` may be a transaction, so the entry commits or rolls back with the caller's work. */
export async function audit(db: Db, entry: AuditEntry): Promise<void> {
  await db.insert(auditLog).values({
    companyId: entry.companyId,
    actorUserId: entry.actorUserId,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId,
    meta: entry.meta ?? null,
    ...(entry.at ? { createdAt: entry.at } : {}),
  });
}
