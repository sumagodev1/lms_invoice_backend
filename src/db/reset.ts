import { audit } from '../lib/audit';
import { removeFile } from '../lib/storage';
import { pgliteDatabase, type Database, type Db } from './database';
import { migrate } from './migrate';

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
 * With `all` (asked for on 2026-12-21): everything but the Super Admin users, see resetAll.
 *
 * Without `apply` nothing changes: it only counts. Everything happens in one transaction; the stored files go after it is
 * committed.
 */
export interface ResetOptions {
  masters: boolean;
  all?: boolean;
  apply: boolean;
}
export interface ResetResult {
  database: string;
  removed: { table: string; rows: number }[];
  files: number;
  applied: boolean;
  /* With all: the email of each Super Admin user kept. */
  kept?: string[];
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
  if (o.all) return resetAll(db, o.apply);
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

/*
 * Everything but the Super Admin users: the system as on a new installation, signed in to by the Super Admins it had. Every
 * table is emptied but these; the other users go, and the roles, the Annexures with their default payment terms and the settings
 * come back as the migrations make them, copied from a new installation built in memory (so they follow any later migration).
 * The Super Admin users keep their sign-in and get the Super Admin role of the new installation.
 */
const KEEP_TABLES = ['schema_migrations', 'users', 'user_permissions', 'roles', 'role_permissions', 'job_locks'];
const SEEDED = ['annexure_types', 'milestone_config_sets', 'milestone_config_items', 'settings'];

export const KEPT_ALL = ['the Super Admin users', 'the roles, Annexure 1 and 2 with their default payment terms and the settings, as on a new installation'];

async function resetAll(db: Database, apply: boolean): Promise<ResetResult> {
  const name = (await db.query<{ name: string }>('SELECT current_database() AS name')).rows[0]!.name;
  const keep = (
    await db.query<{ id: string; email: string; is_active: boolean }>(
      'SELECT u.id, u.email, u.is_active FROM users u JOIN roles r ON r.id = u.role_id WHERE r.is_super AND u.deleted_at IS NULL ORDER BY u.created_at, u.email',
    )
  ).rows;
  if (!keep.some((u) => u.is_active)) throw new Error('No active Super Admin user would be left to sign in. Nothing was changed.');
  const ids = keep.map((u) => u.id);
  const tables = (await db.query<{ t: string }>('SELECT tablename AS t FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename')).rows
    .map((r) => r.t)
    .filter((t) => !KEEP_TABLES.includes(t));
  const tally = async (tx: Db) => {
    const removed: ResetResult['removed'] = [];
    for (const t of tables) removed.push({ table: SEEDED.includes(t) ? `${t} (made again)` : t, rows: await count(tx, t) });
    const users = await tx.query<{ n: number }>('SELECT count(*)::int AS n FROM users WHERE NOT (id = ANY($1::uuid[]))', [ids]);
    removed.push({ table: 'users', rows: users.rows[0]!.n });
    removed.push({ table: 'roles (made again)', rows: await count(tx, 'roles') });
    return removed;
  };
  const kept = keep.map((u) => u.email);
  if (!apply) return { database: name, removed: await tally(db), files: await count(db, 'documents'), applied: false, kept };

  /* A new installation, in memory: what the migrations put in, as they put it (each row as its text, so no value is converted). */
  const fresh = await pgliteDatabase();
  const seed: Record<string, string[]> = {};
  let superRole: string;
  try {
    await migrate(fresh);
    for (const t of [...SEEDED, 'roles', 'role_permissions'])
      seed[t] = (await fresh.query<{ row: string }>(`SELECT x::text AS row FROM ${t} x`)).rows.map((r) => r.row);
    superRole = (await fresh.query<{ id: string }>('SELECT id FROM roles WHERE is_super ORDER BY created_at, name LIMIT 1')).rows[0]!.id;
  } finally {
    await fresh.close();
  }
  const put = (tx: Db, t: string) => tx.query(`INSERT INTO ${t} SELECT (r::${t}).* FROM unnest($1::text[]) AS r`, [seed[t]]);

  const { removed, keys } = await db.transaction(async (tx) => {
    const removed = await tally(tx);
    const keys = (await tx.query<{ storage_key: string }>('SELECT storage_key FROM documents')).rows.map((r) => r.storage_key);
    /* Who made or changed the users and roles kept goes with the others. */
    await tx.query('UPDATE users SET created_by = NULL, updated_by = NULL WHERE id = ANY($1::uuid[])', [ids]);
    await tx.query('UPDATE roles SET created_by = NULL, updated_by = NULL');
    /* One statement, so that no table points at another one emptied (row triggers, the history guards among them, do not run). */
    await tx.query(`TRUNCATE ${tables.join(', ')}`);
    await tx.query('DELETE FROM users WHERE NOT (id = ANY($1::uuid[]))', [ids]);
    const old = (await tx.query<{ id: string }>('SELECT id FROM roles')).rows.map((r) => r.id);
    await tx.query('UPDATE roles SET deleted_at = now() WHERE deleted_at IS NULL');
    await put(tx, 'roles');
    await put(tx, 'role_permissions');
    await tx.query('UPDATE users SET role_id = $1 WHERE id = ANY($2::uuid[])', [superRole, ids]);
    await tx.query('DELETE FROM roles WHERE id = ANY($1::uuid[])', [old]);
    for (const t of SEEDED) await put(tx, t);
    await audit(tx, null, {
      action: 'system.reset_test_data',
      entity: 'system',
      after: { all: true, removed: Object.fromEntries(removed.map((r) => [r.table, r.rows])), kept_users: ids, kept: KEPT_ALL },
      reason: 'Everything entered while testing removed but the Super Admin users (npm run data:reset -- --all)',
    });
    return { removed, keys };
  });
  let gone = 0;
  for (const key of keys)
    await removeFile(key).then(
      () => (gone += 1),
      () => undefined,
    );
  return { database: name, removed, files: gone, applied: true, kept };
}
