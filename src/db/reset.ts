import { audit } from '../lib/audit';
import { removeFile } from '../lib/storage';
import type { Database, Db } from './database';

/*
 * Removes the data entered while testing (asked for on 2026-12-21), so that a test system starts again clean. For a test system
 * only: invoices, payments and the audit log are history everywhere else, and this removes them.
 *
 * Always removed ("activity"): batches and all that hangs on them (terms of the batch, milestones, verifications, student
 * counts, purchase orders, invoices, payments, mails, notifications), their stored files, the synchronization logs, job runs, the
 * document counters (the next invoice is 0001 again) and the audit log. One audit row says afterwards that this was done.
 * With `masters`: also programs, courses, centres, course fees, payment terms made for one program or course, clients and company
 * profiles with their logos.
 * Always kept: users, roles and permissions, the settings, the Annexures with their general payment terms, PO templates and the
 * API connections. Started batches of the other system come back at its next synchronization.
 *
 * Without `apply` nothing changes: it only counts. Everything happens in one transaction; the stored files go after it is
 * committed.
 */
export interface ResetOptions {
  masters: boolean;
  apply: boolean;
}
export interface ResetResult {
  database: string;
  removed: { table: string; rows: number }[];
  files: number;
  applied: boolean;
}

/* Emptied whole, together, so that no table outside the list may point at them (Postgres refuses the TRUNCATE if one does). */
const ACTIVITY = [
  'notification_reads', 'notifications', 'invoice_mails', 'invoice_payments', 'invoices', 'purchase_orders', 'milestone_quantity_changes',
  'placement_verifications', 'milestone_verifications', 'batch_milestones', 'batch_financial_snapshots', 'batch_sync_conflicts', 'batches',
  'api_sync_logs', 'job_runs', 'number_sequences', 'audit_logs',
];
const ACTIVITY_FILES = "owner_type IN ('VERIFICATION', 'PAYMENT', 'INVOICE', 'PURCHASE_ORDER')";
/* In this order, each after what points at it. */
const MASTERS: [table: string, where: string][] = [
  ['course_financial_configs', 'true'],
  ['milestone_config_sets', 'program_id IS NOT NULL OR course_id IS NOT NULL'],
  ['course_links', 'true'],
  ['courses', 'true'],
  ['programs', 'true'],
  ['centres', 'true'],
  ['clients', 'true'],
  ['company_profiles', 'true'],
];
const LOGOS = "owner_type = 'TEMPLATE' AND kind = 'LOGO' AND owner_id IN (SELECT id FROM company_profiles)";

export const KEPT = ['users, roles and permissions', 'settings', 'Annexures and their general payment terms', 'PO templates', 'API connections'];

const count = async (db: Db, table: string, where = 'true') => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0]!.n;

export async function resetTestData(db: Database, o: ResetOptions): Promise<ResetResult> {
  const name = (await db.query<{ name: string }>('SELECT current_database() AS name')).rows[0]!.name;
  if (o.masters) {
    const tied = await count(db, 'po_templates', 'program_id IS NOT NULL');
    if (tied) throw new Error(`${tied} PO template(s) belong to a program, so the programs cannot be removed. Nothing was changed.`);
  }
  const files = `${ACTIVITY_FILES}${o.masters ? ` OR (${LOGOS})` : ''}`;
  const tally = async (tx: Db) => {
    const removed: ResetResult['removed'] = [];
    for (const t of ACTIVITY) removed.push({ table: t, rows: await count(tx, t) });
    removed.push({ table: 'documents', rows: await count(tx, 'documents', files) });
    if (o.masters) for (const [t, where] of MASTERS) removed.push({ table: t, rows: await count(tx, t, where) });
    return removed;
  };
  if (!o.apply) return { database: name, removed: await tally(db), files: await count(db, 'documents', files), applied: false };

  const { removed, keys } = await db.transaction(async (tx) => {
    const removed = await tally(tx);
    const keys = (await tx.query<{ storage_key: string }>(`SELECT storage_key FROM documents WHERE ${files}`)).rows.map((r) => r.storage_key);
    await tx.query(`TRUNCATE ${ACTIVITY.join(', ')}`);
    const logos = o.masters ? (await tx.query<{ id: string }>(`SELECT id FROM documents WHERE ${LOGOS}`)).rows.map((r) => r.id) : [];
    if (o.masters) for (const [t, where] of MASTERS) await tx.query(`DELETE FROM ${t} WHERE ${where}`);
    /* Documents are guarded against deletion: the guard is off for this one statement, in this transaction only. */
    await tx.query('ALTER TABLE documents DISABLE TRIGGER documents_history');
    await tx.query(`DELETE FROM documents WHERE ${ACTIVITY_FILES}${logos.length ? ' OR id = ANY($1::uuid[])' : ''}`, logos.length ? [logos] : []);
    await tx.query('ALTER TABLE documents ENABLE TRIGGER documents_history');
    await audit(tx, null, {
      action: 'system.reset_test_data',
      entity: 'system',
      after: { masters: o.masters, removed: Object.fromEntries(removed.map((r) => [r.table, r.rows])), kept: KEPT },
      reason: 'Data entered while testing removed (npm run data:reset)',
    });
    return { removed, keys };
  });
  let gone = 0;
  for (const key of keys)
    await removeFile(key).then(
      () => (gone += 1),
      () => undefined,
    );
  return { database: name, removed, files: gone, applied: true };
}
