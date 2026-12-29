import { json, one, rows, transaction } from '../../db/database';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { audit, changes } from '../../lib/audit';
import { encrypt } from '../../lib/secrets';
import { ApiCallError, fetchRecords, type ApiConfigRow, type Credentials } from './client';
import { fieldPaths, MAPPABLE, pathValue, type FieldMapping } from './fields';
import { CONFIG_COLUMNS, keepRecognised } from './sync';

/*
 * API configurations (PRD §4.1). Credentials are write-only: stored encrypted (AES-256-GCM), never returned, never written to
 * the audit log (only that they changed).
 */
export interface ApiConfigInput {
  name: string;
  base_url: string;
  endpoint: string;
  http_method: 'GET' | 'POST';
  auth_type: 'NONE' | 'API_KEY_HEADER' | 'BEARER' | 'BASIC';
  auth_header_name?: string | null;
  credentials?: Credentials | null;
  request_params: Record<string, unknown>;
  records_path: string;
  field_mapping: FieldMapping;
  date_format: 'YYYY-MM-DD' | 'DD-MM-YYYY' | 'DD/MM/YYYY' | 'MM/DD/YYYY';
  sync_frequency_minutes?: number | null;
  timeout_ms: number;
  auto_start: boolean;
  is_enabled: boolean;
}

const PUBLIC = `id, name, base_url, endpoint, http_method, auth_type, auth_header_name, (credentials_encrypted IS NOT NULL) AS has_credentials,
  request_params, records_path, field_mapping, date_format, sync_frequency_minutes, timeout_ms, auto_start, is_enabled, last_status, last_checked_at,
  last_error, last_synced_at, created_at, updated_at`;

const unique = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    if (violated(err) === 'uq_api_configurations_name') throw AppError.duplicate('An API configuration with this name already exists');
    throw err;
  });

function credentialErrors(auth: ApiConfigInput['auth_type'], c: Credentials | null | undefined, required: boolean) {
  if (auth === 'NONE' || c === undefined) return required && auth !== 'NONE' ? [{ field: 'body.credentials', message: 'Enter the API credentials' }] : [];
  if (c === null) return [{ field: 'body.credentials', message: 'Enter the API credentials' }];
  const ok = auth === 'API_KEY_HEADER' ? 'key' in c : auth === 'BEARER' ? 'token' in c : 'username' in c && 'password' in c;
  return ok ? [] : [{ field: 'body.credentials', message: auth === 'API_KEY_HEADER' ? 'Enter the API key' : auth === 'BEARER' ? 'Enter the token' : 'Enter the user name and password' }];
}

function mappingErrors(m: FieldMapping) {
  const out: { field: string; message: string }[] = [];
  for (const k of Object.keys(m)) if (!(MAPPABLE as readonly string[]).includes(k)) out.push({ field: `body.field_mapping.${k}`, message: `${k} is not a SARTHI field` });
  return out;
}

const get = async (id: string) => {
  const c = await one(`SELECT ${PUBLIC} FROM api_configurations WHERE id = $1 AND deleted_at IS NULL`, [id]);
  if (!c) throw AppError.notFound('API configuration not found');
  return c;
};

export const integrationsService = {
  list: () => rows(`SELECT ${PUBLIC} FROM api_configurations WHERE deleted_at IS NULL ORDER BY lower(name)`),

  get,

  create(who: By, body: ApiConfigInput) {
    return unique(() =>
      transaction(async (tx) => {
        const errors = [...credentialErrors(body.auth_type, body.credentials, true), ...mappingErrors(body.field_mapping)];
        if (errors.length) throw AppError.validation(errors);
        const r = (await one<{ id: string }>(
          `INSERT INTO api_configurations (name, base_url, endpoint, http_method, auth_type, auth_header_name, credentials_encrypted, request_params,
             records_path, field_mapping, date_format, sync_frequency_minutes, timeout_ms, is_enabled, created_by, updated_by, auto_start)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11, $12, $13, $14, $15, $15, $16) RETURNING id`,
          [
            body.name, body.base_url, body.endpoint, body.http_method, body.auth_type, body.auth_header_name ?? null,
            body.auth_type === 'NONE' || !body.credentials ? null : encrypt(JSON.stringify(body.credentials)), json(body.request_params),
            body.records_path, json(body.field_mapping), body.date_format, body.sync_frequency_minutes ?? null, body.timeout_ms, body.is_enabled, who.id, body.auto_start,
          ],
          tx,
        ))!;
        const { credentials: _c, ...safe } = body;
        await audit(tx, who, { action: 'api_config.create', entity: 'api_configuration', recordId: r.id, after: { ...safe, credentials: body.credentials ? 'entered' : null } });
        return (await one(`SELECT ${PUBLIC} FROM api_configurations WHERE id = $1`, [r.id], tx))!;
      }),
    );
  },

  /* Credentials left out keep the stored ones; a new auth type needs new credentials. */
  update(who: By, id: string, body: ApiConfigInput) {
    return unique(() =>
      transaction(async (tx) => {
        const before = await one<Record<string, unknown> & { auth_type: string; credentials_encrypted: string | null }>(
          `SELECT ${PUBLIC}, credentials_encrypted FROM api_configurations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
          [id],
          tx,
        );
        if (!before) throw AppError.notFound('API configuration not found');
        const authChanged = before.auth_type !== body.auth_type;
        const errors = [
          ...credentialErrors(body.auth_type, body.credentials, authChanged || !before.credentials_encrypted),
          ...mappingErrors(body.field_mapping),
        ];
        if (errors.length) throw AppError.validation(errors);
        const sealed =
          body.auth_type === 'NONE' ? null : body.credentials ? encrypt(JSON.stringify(body.credentials)) : before.credentials_encrypted;
        await tx.query(
          `UPDATE api_configurations SET name = $2, base_url = $3, endpoint = $4, http_method = $5, auth_type = $6, auth_header_name = $7,
             credentials_encrypted = $8, request_params = $9::jsonb, records_path = $10, field_mapping = $11::jsonb, date_format = $12,
             sync_frequency_minutes = $13, timeout_ms = $14, is_enabled = $15, auto_start = $17, updated_at = now(), updated_by = $16
           WHERE id = $1`,
          [
            id, body.name, body.base_url, body.endpoint, body.http_method, body.auth_type, body.auth_header_name ?? null, sealed,
            json(body.request_params), body.records_path, json(body.field_mapping), body.date_format, body.sync_frequency_minutes ?? null,
            body.timeout_ms, body.is_enabled, who.id, body.auto_start,
          ],
        );
        const after = (await one<Record<string, unknown>>(`SELECT ${PUBLIC} FROM api_configurations WHERE id = $1`, [id], tx))!;
        const { credentials_encrypted: _x, ...beforePublic } = before;
        const d = changes(beforePublic, after);
        for (const k of ['updated_at', 'has_credentials']) {
          delete d.before[k];
          delete d.after[k];
        }
        await audit(tx, who, {
          action: 'api_config.update',
          entity: 'api_configuration',
          recordId: id,
          before: d.before,
          after: { ...d.after, ...(body.credentials ? { credentials: 'changed' } : {}) },
        });
        return after;
      }),
    );
  },

  remove(who: By, id: string) {
    return transaction(async (tx) => {
      const c = await one<{ name: string }>('SELECT name FROM api_configurations WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id], tx);
      if (!c) throw AppError.notFound('API configuration not found');
      /* The row and its sync logs stay; the stored credentials are wiped. */
      await tx.query('UPDATE api_configurations SET deleted_at = now(), is_enabled = false, credentials_encrypted = NULL, updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'api_config.delete', entity: 'api_configuration', recordId: id, before: { name: c.name } });
    });
  },

  /*
   * Calls the API once and reports what came back: how many records, the field paths of the fullest record and that record as the
   * mapping reads it. Saved are only the configuration's last status and, while it has no batch id, the fields recognised.
   */
  async test(who: By, id: string) {
    let c = await one<ApiConfigRow>(`SELECT ${CONFIG_COLUMNS} FROM api_configurations WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!c) throw AppError.notFound('API configuration not found');
    try {
      const { httpStatus, records, recognised } = await fetchRecords(c);
      if (recognised) {
        await keepRecognised(who, c, recognised);
        c = { ...c, ...recognised };
      }
      const mapped = MAPPABLE.flatMap((k) => (c!.field_mapping[k] ? [[k, c!.field_mapping[k]!] as const] : []));
      const read = (record: unknown) => mapped.map(([k, p]) => [k, pathValue(record, p) ?? null] as const);
      /* The first record may be an incomplete one; the fullest shows most. */
      const filled = (record: unknown) => read(record).filter(([, v]) => v !== null).length;
      const first = records.slice(0, 500).reduce<unknown>((best, r) => (best === undefined || filled(r) > filled(best) ? r : best), undefined);
      const preview = first === undefined ? null : Object.fromEntries(read(first));
      await one("UPDATE api_configurations SET last_status = 'OK', last_checked_at = now(), last_error = NULL WHERE id = $1 RETURNING id", [id]);
      return { name: c.name, ok: true, http_status: httpStatus, records_found: records.length, field_paths: first === undefined ? [] : fieldPaths(first), mapped_preview: preview, recognised: !!recognised };
    } catch (err) {
      const message = err instanceof ApiCallError ? err.message : 'The API call failed';
      await one("UPDATE api_configurations SET last_status = 'FAILED', last_checked_at = now(), last_error = $2 WHERE id = $1 RETURNING id", [id, message]);
      return { name: c.name, ok: false, http_status: err instanceof ApiCallError ? (err.httpStatus ?? null) : null, error: message };
    }
  },

  logs: async (id: string, limit: number) => {
    await get(id);
    return rows(
      `SELECT l.id, l.trigger, l.status, l.started_at, l.finished_at, l.records_received, l.created, l.updated, l.unchanged, l.skipped,
              l.conflicts, l.error_message, u.name AS triggered_by_name
       FROM api_sync_logs l LEFT JOIN users u ON u.id = l.triggered_by WHERE l.configuration_id = $1 ORDER BY l.started_at DESC LIMIT $2`,
      [id, limit],
    );
  },

  calls: (changes: boolean, limit: number) =>
    rows(
      `SELECT l.id, c.name AS configuration_name, l.trigger, l.status, l.started_at, l.finished_at, l.records_received, l.created, l.updated,
              l.unchanged, l.skipped, l.conflicts, l.error_message, u.name AS triggered_by_name
       FROM api_sync_logs l JOIN api_configurations c ON c.id = l.configuration_id LEFT JOIN users u ON u.id = l.triggered_by
       ${changes ? "WHERE l.created > 0 OR l.updated > 0 OR l.conflicts > 0 OR l.status = 'FAILED'" : ''}
       ORDER BY l.started_at DESC LIMIT $1`,
      [limit],
    ),

  log: async (logId: string) => {
    const l = await one<{ started_at: Date; finished_at: Date | null; created: number; updated: number; conflicts: number }>(
      `SELECT l.*, c.name AS configuration_name, u.name AS triggered_by_name FROM api_sync_logs l
       JOIN api_configurations c ON c.id = l.configuration_id LEFT JOIN users u ON u.id = l.triggered_by WHERE l.id = $1`,
      [logId],
    );
    if (!l) throw AppError.notFound('Sync log not found');
    /* Nothing is stored twice: each change is a row of the audit log that names this call. The times only keep the search short. */
    const changes = await rows(
      `SELECT a.id, a.action, b.id AS batch_id, b.name AS batch_name, b.external_code,
              CASE WHEN a.action <> 'batch_conflict.open' THEN a.before
                   WHEN a.after->>'field' = 'course_id' THEN a.after->'local_value' ELSE jsonb_build_object(a.after->>'field', a.after->'local_value') END AS before,
              CASE WHEN a.action <> 'batch_conflict.open' THEN a.after - 'sync_log_id'
                   WHEN a.after->>'field' = 'course_id' THEN a.after->'api_value' ELSE jsonb_build_object(a.after->>'field', a.after->'api_value') END AS after
       FROM audit_logs a LEFT JOIN batches b ON b.id::text = CASE WHEN a.action = 'batch_conflict.open' THEN a.after->>'batch_id' ELSE a.record_id END
       WHERE a.created_at >= $2 AND a.created_at <= coalesce($3::timestamptz, now()) + interval '1 minute' AND a.after->>'sync_log_id' = $1
       ORDER BY a.id LIMIT 200`,
      [logId, l.started_at, l.finished_at],
    );
    return { ...l, changes };
  },
};
