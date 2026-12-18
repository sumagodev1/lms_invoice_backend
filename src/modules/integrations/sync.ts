import { database, json, one, rows, type Db } from '../../db/database';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { withJobLock } from '../../jobs/locks';
import { audit } from '../../lib/audit';
import { parseDate } from '../../lib/dates';
import { logger } from '../../lib/logger';
import { ApiCallError, fetchRecords, pathValue, type ApiConfigRow, type Mappable } from './client';

/*
 * Batch synchronization (PRD §4.1–4.6). Each record of the API answer is matched to a SARTHI batch by its third-party id (or,
 * once, to a hand-entered batch of the same course and name: OPEN_QUESTIONS Q-26) and handled in its own transaction, so one
 * bad record does not stop the others:
 * - a new record becomes a Draft batch (source API); a record with missing values becomes an incomplete Draft;
 * - on a Draft, a field the API filled before is updated; a field entered by hand is never overwritten: the API value becomes
 *   a difference for review;
 * - on an Approved batch nothing changes by itself: every different value becomes a difference for review (Q-27);
 * - a Cancelled batch is left alone.
 * Masters (programs, courses) are never created from the API: a course that cannot be found leaves the course empty, with a
 * warning in the sync log.
 */
type Field = 'name' | 'course_id' | 'batch_quantity' | 'approved_quantity' | 'start_date' | 'end_date' | 'annexure_type_id';
const FIELDS: Field[] = ['name', 'course_id', 'batch_quantity', 'approved_quantity', 'start_date', 'end_date', 'annexure_type_id'];

interface Incoming {
  external_id: string;
  values: Partial<Record<Field, unknown>>;
  program_id: string | null;
}

interface LogEntry {
  record: string;
  level: 'skipped' | 'warning';
  message: string;
}

type Outcome = 'created' | 'updated' | 'unchanged' | 'skipped';

class Skip extends Error {}

interface Local {
  id: string;
  status: string;
  program_id: string | null;
  course_id: string | null;
  name: string | null;
  batch_quantity: number | null;
  approved_quantity: number | null;
  start_date: string | null;
  end_date: string | null;
  annexure_type_id: string | null;
  external_id: string | null;
  field_sources: Record<string, string>;
  deleted_at: Date | null;
}

const LOCAL_COLUMNS = `id, status, program_id, course_id, name, batch_quantity, approved_quantity, start_date, end_date, annexure_type_id,
  external_id, field_sources, deleted_at`;

const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
const str = (v: unknown) => String(v).trim();

/* Reads one record through the mapping; problems with single values are warnings and the value is left out. */
async function read(db: Db, c: ApiConfigRow, record: unknown, warn: (m: string) => void): Promise<Incoming> {
  const raw = (f: Mappable) => {
    const p = c.field_mapping[f];
    return p ? pathValue(record, p) : undefined;
  };
  const id = raw('external_id');
  if (!present(id) || (typeof id !== 'string' && typeof id !== 'number')) throw new Skip('The record has no third-party id');
  const external_id = str(id);
  if (external_id.length > 120) throw new Skip('The third-party id is longer than 120 characters');
  const values: Incoming['values'] = {};

  const name = raw('name');
  if (present(name)) {
    const n = str(name);
    if (n.length > 200) warn('The batch name is longer than 200 characters; left out');
    else values.name = n;
  }

  for (const [f, min] of [['batch_quantity', 1], ['approved_quantity', 0]] as const) {
    const v = raw(f);
    if (!present(v)) continue;
    const n = typeof v === 'number' ? v : /^\s*\d+\s*$/.test(String(v)) ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < min || n > 1_000_000) warn(`${f} "${str(v)}" is not a valid number; left out`);
    else values[f] = n;
  }

  for (const f of ['start_date', 'end_date'] as const) {
    const v = raw(f);
    if (!present(v)) continue;
    const d = parseDate(v, c.date_format);
    if (!d) warn(`${f} "${str(v)}" is not a date in the format ${c.date_format}; left out`);
    else values[f] = d;
  }
  if (typeof values.start_date === 'string' && typeof values.end_date === 'string' && values.end_date < values.start_date) {
    warn('The end date is before the start date; both dates left out');
    delete values.start_date;
    delete values.end_date;
  }
  if (typeof values.approved_quantity === 'number' && typeof values.batch_quantity === 'number' && values.approved_quantity > values.batch_quantity) {
    warn('Approved candidates are more than the batch quantity; approved candidates left out');
    delete values.approved_quantity;
  }

  /* Program: by third-party id, else code, else name. */
  let program_id: string | null = null;
  const pid = raw('program_external_id'), pcode = raw('program_code'), pname = raw('program_name');
  if (present(pid) || present(pcode) || present(pname)) {
    const [sql, v] = present(pid)
      ? ['external_id = $1', str(pid)]
      : present(pcode)
        ? ['lower(code) = lower($1)', str(pcode)]
        : ['lower(name) = lower($1)', str(pname)];
    const p = await one<{ id: string }>(`SELECT id FROM programs WHERE ${sql} AND deleted_at IS NULL`, [v], db);
    if (p) program_id = p.id;
    else warn(`Program "${v}" not found in SARTHI`);
  }

  /* Course: by third-party id, else code, else name (within the program when known). */
  const cid = raw('course_external_id'), ccode = raw('course_code'), cname = raw('course_name');
  if (present(cid) || present(ccode) || present(cname)) {
    const [sql, v] = present(cid)
      ? ['external_id = $1', str(cid)]
      : present(ccode)
        ? ['lower(code) = lower($1)', str(ccode)]
        : ['lower(name) = lower($1)', str(cname)];
    const found = await rows<{ id: string; program_id: string }>(
      `SELECT id, program_id FROM courses WHERE ${sql} AND deleted_at IS NULL AND ($2::uuid IS NULL OR program_id = $2) LIMIT 2`,
      [v, program_id],
      db,
    );
    if (found.length === 1) {
      values.course_id = found[0]!.id;
      program_id = found[0]!.program_id;
    } else warn(found.length ? `Course "${v}" matches more than one course; map the course id or code` : `Course "${v}" not found in SARTHI`);
  }

  const acode = raw('annexure_code');
  if (present(acode)) {
    const t = await one<{ id: string }>('SELECT id FROM annexure_types WHERE code = upper($1)', [str(acode)], db);
    if (t) values.annexure_type_id = t.id;
    else warn(`Annexure type "${str(acode)}" not found`);
  }
  return { external_id, values, program_id };
}

async function openConflict(db: Db, who: By | null, b: Local, field: Field, local: unknown, apiValue: unknown, logId: string): Promise<boolean> {
  /* A difference the user dismissed for this same API value is not raised again. */
  const dismissed = await one(
    "SELECT 1 FROM batch_sync_conflicts WHERE batch_id = $1 AND field = $2 AND status = 'DISMISSED' AND api_value = $3::jsonb",
    [b.id, field, json(apiValue)],
    db,
  );
  if (dismissed) return false;
  const r = await one<{ id: string }>(
    `INSERT INTO batch_sync_conflicts (batch_id, field, local_value, api_value, sync_log_id) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)
     ON CONFLICT (batch_id, field) WHERE status = 'OPEN'
       DO UPDATE SET local_value = EXCLUDED.local_value, api_value = EXCLUDED.api_value, sync_log_id = EXCLUDED.sync_log_id, detected_at = now()
       WHERE batch_sync_conflicts.api_value IS DISTINCT FROM EXCLUDED.api_value
     RETURNING id`,
    [b.id, field, json(local), json(apiValue), logId],
    db,
  );
  if (!r) return false;
  await audit(db, who, { action: 'batch_conflict.open', entity: 'batch_conflict', recordId: r.id, after: { batch_id: b.id, field, local_value: local, api_value: apiValue } });
  return true;
}

async function handle(db: Db, who: By | null, c: ApiConfigRow, record: unknown, logId: string, warn: (m: string) => void, seen: Set<string>) {
  const inc = await read(db, c, record, warn);
  if (seen.has(inc.external_id)) throw new Skip('The same third-party id appears more than once in the answer; only the first is used');
  seen.add(inc.external_id);
  let b = await one<Local>(`SELECT ${LOCAL_COLUMNS} FROM batches WHERE external_id = $1 FOR UPDATE`, [inc.external_id], db);
  if (b?.deleted_at) throw new Skip('This batch was deleted in SARTHI as a draft; it is not created again');
  let linked = false;
  if (!b && typeof inc.values.course_id === 'string' && typeof inc.values.name === 'string') {
    b = await one<Local>(
      `SELECT ${LOCAL_COLUMNS} FROM batches WHERE course_id = $1 AND lower(name) = lower($2) AND external_id IS NULL AND deleted_at IS NULL FOR UPDATE`,
      [inc.values.course_id, inc.values.name],
      db,
    );
    linked = !!b;
  }

  if (!b) {
    const sources = Object.fromEntries(Object.keys(inc.values).map((k) => [k, 'API']));
    if (inc.program_id) sources.program_id = 'API';
    const v = inc.values;
    const created = (await one<{ id: string }>(
      `INSERT INTO batches (program_id, course_id, name, batch_quantity, approved_quantity, start_date, end_date, annexure_type_id,
         source, external_id, field_sources, last_synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'API', $9, $10::jsonb, now()) RETURNING id`,
      [inc.program_id, v.course_id ?? null, v.name ?? null, v.batch_quantity ?? null, v.approved_quantity ?? null, v.start_date ?? null,
        v.end_date ?? null, v.annexure_type_id ?? null, inc.external_id, json(sources)],
      db,
    ))!;
    await audit(db, who, { action: 'batch.sync_create', entity: 'batch', recordId: created.id, after: { external_id: inc.external_id, ...v, program_id: inc.program_id, sync_log_id: logId } });
    return { outcome: 'created' as Outcome, conflicts: 0 };
  }

  if (b.status === 'CANCELLED') {
    await db.query('UPDATE batches SET last_synced_at = now() WHERE id = $1', [b.id]);
    return { outcome: 'unchanged' as Outcome, conflicts: 0 };
  }

  const set: Partial<Record<Field | 'program_id', unknown>> = {};
  const sources = { ...b.field_sources };
  let conflicts = 0;
  for (const f of FIELDS) {
    if (!(f in inc.values)) continue;
    const api = inc.values[f];
    if (b[f] === api) continue;
    if (b.status === 'DRAFT' && sources[f] !== 'MANUAL') {
      set[f] = api;
      sources[f] = 'API';
      if (f === 'course_id') {
        set.program_id = inc.program_id;
        sources.program_id = 'API';
      }
    } else {
      const local = f === 'course_id' ? { course_id: b.course_id, program_id: b.program_id } : b[f];
      const apiValue = f === 'course_id' ? { course_id: api, program_id: inc.program_id } : api;
      if (await openConflict(db, who, b, f, local, apiValue, logId)) conflicts += 1;
    }
  }
  /* The draft must stay consistent with the values it keeps. */
  const next = { ...b, ...set } as Local;
  if (next.start_date && next.end_date && next.end_date < next.start_date) {
    warn('The API dates would put the end date before the start date; dates not changed');
    delete set.start_date;
    delete set.end_date;
  }
  if (next.approved_quantity != null && next.batch_quantity != null && next.approved_quantity > next.batch_quantity) {
    warn('The API quantities would make approved candidates more than the batch quantity; quantities not changed');
    delete set.approved_quantity;
    delete set.batch_quantity;
  }
  const keys = Object.keys(set) as (Field | 'program_id')[];
  if (keys.length || linked) {
    const assignments = keys.map((k, i) => `${k} = $${i + 4}`);
    await db.query(
      `UPDATE batches SET ${[...assignments, 'external_id = $2', 'field_sources = $3::jsonb', 'last_synced_at = now()', 'updated_at = now()'].join(', ')} WHERE id = $1`,
      [b.id, inc.external_id, json(sources), ...keys.map((k) => set[k])],
    );
    const before = Object.fromEntries(keys.map((k) => [k, b![k]]));
    await audit(db, who, {
      action: 'batch.sync_update',
      entity: 'batch',
      recordId: b.id,
      before: linked ? { ...before, external_id: null } : before,
      after: { ...set, ...(linked ? { external_id: inc.external_id } : {}), sync_log_id: logId },
    });
    return { outcome: 'updated' as Outcome, conflicts };
  }
  await db.query('UPDATE batches SET last_synced_at = now() WHERE id = $1', [b.id]);
  return { outcome: 'unchanged' as Outcome, conflicts };
}

export interface SyncResult {
  log_id: string;
  status: 'SUCCESS' | 'PARTIAL' | 'FAILED';
  records_received: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  conflicts: number;
  errors: LogEntry[];
  error_message: string | null;
}

const MAX_LOG_ENTRIES = 500;

async function run(c: ApiConfigRow, trigger: 'MANUAL' | 'SCHEDULED', who: By | null): Promise<SyncResult> {
  const db = database();
  const log = (await one<{ id: string }>(
    'INSERT INTO api_sync_logs (configuration_id, trigger, triggered_by) VALUES ($1, $2, $3) RETURNING id',
    [c.id, trigger, who?.id ?? null],
    db,
  ))!;
  const result: SyncResult = {
    log_id: log.id,
    status: 'SUCCESS',
    records_received: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    conflicts: 0,
    errors: [],
    error_message: null,
  };
  const note = (e: LogEntry) => result.errors.length < MAX_LOG_ENTRIES && result.errors.push(e);
  try {
    const { records } = await fetchRecords(c);
    result.records_received = records.length;
    const seen = new Set<string>();
    for (const [i, record] of records.entries()) {
      const label = (() => {
        const p = c.field_mapping.external_id;
        const v = p ? pathValue(record, p) : undefined;
        return present(v) && (typeof v === 'string' || typeof v === 'number') ? str(v).slice(0, 120) : `#${i + 1}`;
      })();
      const warnings: string[] = [];
      try {
        const r = await db.transaction((tx) => handle(tx, who, c, record, log.id, (m) => warnings.push(m), seen));
        result[r.outcome] += 1;
        result.conflicts += r.conflicts;
        for (const w of warnings) note({ record: label, level: 'warning', message: w });
      } catch (err) {
        result.skipped += 1;
        const constraint = violated(err);
        const message =
          err instanceof Skip
            ? err.message
            : constraint === 'uq_batches_name'
              ? 'Another batch of this course already has this name'
              : constraint === 'uq_batches_external'
                ? 'The same third-party id appears more than once in the answer'
                : 'The record could not be saved';
        if (!(err instanceof Skip) && !constraint) logger.error({ err, configuration: c.id, record: label }, 'api sync record failed');
        note({ record: label, level: 'skipped', message });
      }
    }
    result.status = result.skipped > 0 || result.errors.length > 0 ? 'PARTIAL' : 'SUCCESS';
  } catch (err) {
    result.status = 'FAILED';
    result.error_message = err instanceof ApiCallError || err instanceof Error ? err.message : 'The synchronization failed';
    if (!(err instanceof ApiCallError)) logger.error({ err, configuration: c.id }, 'api sync failed');
  }
  await db.query(
    `UPDATE api_sync_logs SET status = $2, finished_at = now(), records_received = $3, created = $4, updated = $5, unchanged = $6,
       skipped = $7, conflicts = $8, errors = $9::jsonb, error_message = $10
     WHERE id = $1`,
    [log.id, result.status, result.records_received, result.created, result.updated, result.unchanged, result.skipped, result.conflicts,
      json(result.errors), result.error_message],
  );
  await db.query(
    `UPDATE api_configurations SET last_status = $2, last_checked_at = now(), last_error = $3,
       last_synced_at = CASE WHEN $2 = 'OK' THEN now() ELSE last_synced_at END
     WHERE id = $1`,
    [c.id, result.status === 'FAILED' ? 'FAILED' : 'OK', result.error_message],
  );
  await audit(db, who, {
    action: 'api.sync',
    entity: 'api_configuration',
    recordId: c.id,
    after: { log_id: log.id, trigger, status: result.status, created: result.created, updated: result.updated, skipped: result.skipped, conflicts: result.conflicts },
  });
  return result;
}

export const CONFIG_COLUMNS = `id, name, base_url, endpoint, http_method, auth_type, auth_header_name, credentials_encrypted, request_params,
  records_path, field_mapping, date_format, timeout_ms`;

/* Runs one synchronization of a configuration (one at a time per configuration). */
export async function syncConfiguration(configId: string, trigger: 'MANUAL' | 'SCHEDULED', who: By | null): Promise<SyncResult> {
  const c = await one<ApiConfigRow & { is_enabled: boolean }>(
    `SELECT ${CONFIG_COLUMNS}, is_enabled FROM api_configurations WHERE id = $1 AND deleted_at IS NULL`,
    [configId],
  );
  if (!c) throw AppError.notFound('API configuration not found');
  if (!c.field_mapping.external_id) throw AppError.state('Map the third-party id (external_id) before synchronizing.');
  if (trigger === 'SCHEDULED' && !c.is_enabled) throw AppError.state('This API configuration is switched off.');
  const r = await withJobLock(database(), `api-sync:${configId}`, Math.ceil(c.timeout_ms / 1000) + 600, () => run(c, trigger, who));
  if (!r.ran) throw AppError.conflict('A synchronization of this configuration is already running.');
  return r.result;
}

/* The scheduled job: every enabled configuration whose sync frequency has passed. */
export async function syncDueConfigurations(): Promise<{ synced: number; failed: number; busy: number }> {
  const due = await rows<{ id: string }>(
    `SELECT id FROM api_configurations
     WHERE deleted_at IS NULL AND is_enabled AND sync_frequency_minutes IS NOT NULL
       AND (last_checked_at IS NULL OR last_checked_at <= now() - make_interval(mins => sync_frequency_minutes))
     ORDER BY last_checked_at NULLS FIRST`,
  );
  const out = { synced: 0, failed: 0, busy: 0 };
  for (const { id } of due) {
    try {
      const r = await syncConfiguration(id, 'SCHEDULED', null);
      if (r.status === 'FAILED') out.failed += 1;
      else out.synced += 1;
    } catch (err) {
      if (err instanceof AppError && err.status === 409) out.busy += 1;
      else {
        out.failed += 1;
        logger.error({ err, configuration: id }, 'scheduled api sync failed');
      }
    }
  }
  return out;
}
