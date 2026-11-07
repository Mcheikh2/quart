import type { Db } from '@/server/db/client';
import { auditLog } from '@/server/db/schema';

export interface AuditEntry {
  companyId: string | null;
  actorUserId: string;
  action: string;
  targetType: string;
  targetId: string;
  meta?: object;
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
  });
}
