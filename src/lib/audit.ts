import { json, type Db } from '../db/database';
import type { By } from '../http/api';

/*
 * One audit row per change, written in the same transaction as the change (PRD §23): action, entity, record, the values before
 * and after, the reason, the user (id and name) and the request id. The table refuses updates and deletes.
 */
export interface AuditEntry {
  action: string;
  entity: string;
  recordId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
}

export async function audit(db: Db, who: By | null, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_logs (action, entity, record_id, before, after, reason, user_id, user_name, request_id)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, $9)`,
    [
      e.action,
      e.entity,
      e.recordId ?? null,
      e.before === undefined ? null : json(e.before),
      e.after === undefined ? null : json(e.after),
      e.reason ?? null,
      who?.id ?? null,
      who?.name ?? 'System',
      who?.requestId ?? null,
    ],
  );
}

/* Only the fields that changed: { field: [before, after] } … as two objects, for a readable history. */
export function changes<T extends Record<string, unknown>>(before: T, after: Partial<T>): { before: Partial<T>; after: Partial<T> } {
  const b: Partial<T> = {};
  const a: Partial<T> = {};
  for (const key of Object.keys(after) as (keyof T)[]) {
    if (after[key] === undefined) continue;
    if (JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null)) {
      b[key] = before[key];
      a[key] = after[key];
    }
  }
  return { before: b, after: a };
}
