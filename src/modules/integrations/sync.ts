import { createHash } from 'node:crypto';
import { database, json, one, rows, type Db } from '../../db/database';
import { onBatchEnd } from '../../domain/milestones/dates';
import { refreshBatch } from '../../domain/milestones/engine';
import type { MilestoneTerms } from '../../domain/milestones/types';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { withJobLock } from '../../jobs/locks';
import { audit } from '../../lib/audit';
import { notify } from '../notifications/notifications.service';
import { advanceBatches, annexureOfCourse } from '../batches/start';
import { refreshCounts } from '../invoices/invoices.service';
import { centreFromThere } from '../masters/centres.service';
import { parseDate } from '../../lib/dates';
import { batchText, displayDate } from '../../lib/format';
import { logger } from '../../lib/logger';
import { ApiCallError, fetchRecords, type ApiConfigRow } from './client';
import { pathValue, type Mappable } from './fields';
import type { Recognised } from './recognise';

/*
 * Batch synchronization (PRD §4.1–4.6). Each record of the API answer is matched to a SARTHI batch by its batch id and by nothing
 * else (OPEN_QUESTIONS Q-26), and handled in its own transaction, so one bad record does not stop the others:
 * - a new record becomes a Draft batch (source API); a record with missing values becomes an incomplete Draft;
 * - on a Draft, a field the API filled before is updated; a field entered by hand is never overwritten: the API value becomes
 *   a difference for review;
 * - on an Approved batch nothing changes by itself: every different value becomes a difference for review (Q-27);
 * - a Cancelled batch is left alone.
 * A batch that has ended in the system it started in ends here too, with its final end date (takeEnd below). Its centre follows that
 * system; a centre that is new is added.
 * Programs and courses are added from the API only where the connection says so (auto_start). There a course is recognised by its
 * id, by a link kept from before, by its code, or by its name in the same program; nobody is asked, because a batch is configured by
 * its batch id and not by its course (Q-49). Without auto_start a course that cannot be found leaves the course empty, with a warning in the log.
 */
type Field = 'name' | 'course_id' | 'batch_quantity' | 'approved_quantity' | 'start_date' | 'end_date' | 'annexure_type_id';
const FIELDS: Field[] = ['name', 'course_id', 'batch_quantity', 'approved_quantity', 'start_date', 'end_date', 'annexure_type_id'];

interface Incoming {
  external_id: string;
  values: Partial<Record<Field, unknown>>;
  program_id: string | null;
  info: Info;
}

/* What is shown of the batch and is no part of its terms; taken over at every sync. */
interface Info {
  external_code: string | null;
  external_course: { id: string | null; code: string | null; name: string | null } | null;
  centre_id: string | null;
  external_started_at: string | null;
  external_ended_at: string | null;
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
  external_code: string | null;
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
  external_ended_at: Date | null;
  centre_id: string | null;
  field_sources: Record<string, string>;
  deleted_at: Date | null;
}

const LOCAL_COLUMNS = `id, external_code, status, program_id, course_id, name, batch_quantity, approved_quantity, start_date, end_date, annexure_type_id,
  external_id, external_ended_at, centre_id, field_sources, deleted_at`;

const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
const str = (v: unknown) => String(v).trim();

/* Reads one record through the mapping; problems with single values are warnings and the value is left out. */
async function read(db: Db, who: By | null, c: ApiConfigRow, record: unknown, warn: (m: string) => void, unsure: Set<string>): Promise<Incoming> {
  const raw = (f: Mappable) => {
    const p = c.field_mapping[f];
    return p ? pathValue(record, p) : undefined;
  };
  const id = raw('external_id');
  if (!present(id) || (typeof id !== 'string' && typeof id !== 'number')) throw new Skip(`The record has no value in "${c.field_mapping.external_id}", the field entered as the batch id`);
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
    else if (c.auto_start) program_id = await addProgram(db, who, { id: short(pid, 120), code: short(pcode, 40), name: short(pname, 200) }, warn);
    else warn(`Program "${v}" not found in SARTHI`);
  }

  /* Course: by third-party id, else code, else name (within the program when known). */
  const cid = raw('course_external_id'), ccode = raw('course_code'), cname = raw('course_name');
  if (c.auto_start && present(cid)) {
    const course = await recogniseCourse(db, who, { id: str(cid), code: short(ccode, 40), name: short(cname, 300) }, program_id, warn);
    if (course) {
      values.course_id = course.id;
      program_id = course.program_id;
    }
  } else if (present(cid) || present(ccode) || present(cname)) {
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
  const moment = (f: 'started_at' | 'ended_at') => {
    const v = raw(f);
    if (!present(v)) return null;
    const at = new Date(typeof v === 'number' ? v : str(v));
    if (!Number.isNaN(at.getTime())) return at.toISOString();
    warn(`${f} "${str(v)}" is not a date and time; left out`);
    return null;
  };
  const info: Info = {
    external_code: short(raw('batch_code'), 60),
    external_course: present(cid) || present(ccode) || present(cname) ? { id: short(cid, 120), code: short(ccode, 120), name: short(cname, 300) } : null,
    centre_id: await centreFromThere(db, who, {
      id: short(raw('centre_external_id'), 120),
      code: short(raw('centre_code'), 60),
      name: short(raw('centre_name'), 200),
      district: short(raw('district_name'), 200),
      district_unsure: unsure.has(centreKey(c, record)),
    }),
    external_started_at: moment('started_at'),
    external_ended_at: moment('ended_at'),
  };
  return { external_id, values, program_id, info };
}

/*
 * The centres that one answer places in more than one district (each batch there has a district of its own). Following every record
 * would change the centre back and forth at each call.
 */
const centreKey = (c: ApiConfigRow, record: unknown): string => {
  const at = (f: 'centre_external_id' | 'centre_code' | 'centre_name') => (c.field_mapping[f] ? pathValue(record, c.field_mapping[f]!) : undefined);
  const v = [at('centre_external_id'), at('centre_code'), at('centre_name')].find(present);
  return present(v) ? str(v).toLowerCase() : '';
};
function unsureCentres(c: ApiConfigRow, records: unknown[]): Set<string> {
  const districts = new Map<string, string>();
  const out = new Set<string>();
  for (const record of records) {
    const key = centreKey(c, record);
    const v = c.field_mapping.district_name ? pathValue(record, c.field_mapping.district_name) : undefined;
    if (!key || !present(v)) continue;
    if (districts.has(key) && districts.get(key) !== str(v)) out.add(key);
    districts.set(key, str(v));
  }
  return out;
}

const short = (v: unknown, max: number): string | null => (present(v) ? str(v).slice(0, max) : null);

interface Named {
  code: string | null;
  name: string | null;
}

/* The program by its code or its name (its id is not known here), else a new one. Only with auto_start. */
async function addProgram(db: Db, who: By | null, p: Named & { id: string | null }, warn: (m: string) => void): Promise<string | null> {
  const find = () =>
    one<{ id: string }>(
      `SELECT id FROM programs WHERE deleted_at IS NULL AND (lower(code) = lower($1) OR lower(name) = lower($2))
       ORDER BY (lower(code) = lower($1)) DESC NULLS LAST LIMIT 1`,
      [p.code ?? '', p.name ?? ''],
      db,
    );
  const known = await find();
  if (known) return known.id;
  if (!p.name || p.name.length < 2) {
    warn('The program is not known here and its name is missing');
    return null;
  }
  const r = await one<{ id: string }>(
    `INSERT INTO programs (name, code, source, external_id) VALUES ($1, $2, 'API', $3) ON CONFLICT DO NOTHING RETURNING id`,
    [p.name, p.code, p.id],
    db,
  );
  if (!r) return (await find())?.id ?? null;
  await audit(db, who, { action: 'program.create', entity: 'program', recordId: r.id, after: { name: p.name, code: p.code, external_id: p.id, source: 'API' } });
  return r.id;
}

/*
 * The course of here that a course of the other system is: by its id or a kept link, else by its code, else by its name in the same
 * program, else a new one. It only groups batches: each batch id has its own Annexure and fee (OPEN_QUESTIONS Q-49).
 */
async function recogniseCourse(db: Db, who: By | null, there: Named & { id: string }, programId: string | null, warn: (m: string) => void) {
  const known = await one<{ id: string; program_id: string }>(
    `SELECT c.id, c.program_id FROM courses c WHERE c.deleted_at IS NULL
       AND (c.external_id = $1 OR c.id IN (SELECT course_id FROM course_links WHERE external_id = $1))
     ORDER BY (c.external_id = $1) DESC NULLS LAST LIMIT 1`,
    [there.id],
    db,
  );
  if (known) return known;
  const coded = there.code
    ? await one<{ id: string; program_id: string }>(
        'SELECT id, program_id FROM courses WHERE deleted_at IS NULL AND external_id IS NULL AND lower(code) = lower($1) AND ($2::uuid IS NULL OR program_id = $2)',
        [there.code, programId],
        db,
      )
    : null;
  const same =
    coded ??
    (there.name && programId
      ? await one<{ id: string; program_id: string }>(
          `SELECT id, program_id FROM courses WHERE deleted_at IS NULL AND program_id = $1 AND lower(name) = lower($2)
           ORDER BY is_active DESC, category IS NULL DESC, created_at, id LIMIT 1`,
          [programId, there.name],
          db,
        )
      : null);
  if (same) {
    await db.query(
      `INSERT INTO course_links (external_id, external_name, course_id, created_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (external_id) DO UPDATE SET external_name = EXCLUDED.external_name, course_id = EXCLUDED.course_id, created_at = now(), created_by = EXCLUDED.created_by`,
      [there.id, there.name, same.id, who?.id ?? null],
    );
    await audit(db, who, { action: 'course.link', entity: 'course', recordId: same.id, after: { external_course: there } });
    return same;
  }
  if (!there.name || there.name.length < 2 || !programId) {
    warn(programId ? 'The course is not known here and its name is missing' : 'The program is not known, so the course could not be added');
    return null;
  }
  const codeTaken = there.code ? !!(await one('SELECT 1 FROM courses WHERE deleted_at IS NULL AND lower(code) = lower($1)', [there.code], db)) : true;
  const r = (await one<{ id: string }>(
    `INSERT INTO courses (program_id, name, code, source, external_id) VALUES ($1, $2, $3, 'API', $4) RETURNING id`,
    [programId, there.name, codeTaken ? null : there.code, there.id],
    db,
  ))!;
  await audit(db, who, { action: 'course.create', entity: 'course', recordId: r.id, after: { program_id: programId, ...there, source: 'API' } });
  return { id: r.id, program_id: programId };
}

/* A value the other system does not give keeps what is here. */
const saveInfo = (db: Db, c: ApiConfigRow, id: string, i: Info) =>
  db.query(
    `UPDATE batches SET last_synced_at = now(), api_configuration_id = $2, external_code = coalesce($3, external_code),
       external_course = coalesce($4::jsonb, external_course), centre_id = coalesce($5::uuid, centre_id),
       field_sources = CASE WHEN $5::uuid IS NULL THEN field_sources ELSE field_sources || '{"centre_id": "API"}'::jsonb END,
       external_started_at = coalesce($6::timestamptz, external_started_at), external_ended_at = coalesce($7::timestamptz, external_ended_at)
     WHERE id = $1`,
    [
      id, c.id, i.external_code, i.external_course ? json(i.external_course) : null, i.centre_id,
      i.external_started_at, i.external_ended_at,
    ],
  );

const FIELD_TEXT: Record<Field, string> = {
  name: 'name',
  course_id: 'course',
  batch_quantity: 'batch quantity',
  approved_quantity: 'number of candidates',
  start_date: 'start date',
  end_date: 'end date',
  annexure_type_id: 'Annexure',
};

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
  await notify(db, {
    kind: 'BATCH_CHANGED',
    key: `changed:${r.id}:${createHash('sha256').update(String(json(apiValue))).digest('hex').slice(0, 16)}`,
    title: `The ${FIELD_TEXT[field]} of ${batchText(b, 'a batch')} is different in the other system`,
    body: 'Nothing was changed here. Open the batch to take the new value or keep the one here.',
    batchId: b.id,
  });
  await audit(db, who, { action: 'batch_conflict.open', entity: 'batch_conflict', recordId: r.id, after: { batch_id: b.id, field, local_value: local, api_value: apiValue, sync_log_id: logId } });
  return true;
}

async function handle(db: Db, who: By | null, c: ApiConfigRow, record: unknown, logId: string, warn: (m: string) => void, seen: Set<string>, unsure: Set<string>) {
  const inc = await read(db, who, c, record, warn, unsure);
  if (seen.has(inc.external_id)) throw new Skip('The same batch id appears more than once in the answer; only the first is used');
  seen.add(inc.external_id);
  const b = await one<Local>(`SELECT ${LOCAL_COLUMNS} FROM batches WHERE external_id = $1 FOR UPDATE`, [inc.external_id], db);
  if (b?.deleted_at) throw new Skip('This batch was deleted in SARTHI as a draft; it is not created again');

  if (!b) {
    /* Not taken for the same batch, but said once, so that the same students are not invoiced twice. */
    if (typeof inc.values.course_id === 'string' && typeof inc.values.name === 'string') {
      const byHand = await one(
        `SELECT 1 FROM batches WHERE course_id = $1 AND lower(name) = lower($2) AND external_id IS NULL AND deleted_at IS NULL AND status <> 'CANCELLED'`,
        [inc.values.course_id, inc.values.name],
        db,
      );
      if (byHand) warn(`A batch entered by hand has the same course and name ("${inc.values.name}"). They are kept as two batches; if they are the same one, cancel or delete one of them`);
    }
    const sources = Object.fromEntries(Object.keys(inc.values).map((k) => [k, 'API']));
    if (inc.program_id) sources.program_id = 'API';
    const v = inc.values;
    /* Without an Annexure from the API, the one configured for the course. The API may still name another later. */
    if (!v.annexure_type_id && typeof v.course_id === 'string') v.annexure_type_id = (await annexureOfCourse(db, v.course_id, (v.start_date as string | undefined) ?? null)) ?? undefined;
    const created = (await one<{ id: string }>(
      `INSERT INTO batches (program_id, course_id, name, batch_quantity, approved_quantity, start_date, end_date, annexure_type_id,
         source, external_id, field_sources, last_synced_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'API', $9, $10::jsonb, now()) RETURNING id`,
      [inc.program_id, v.course_id ?? null, v.name ?? null, v.batch_quantity ?? null, v.approved_quantity ?? null, v.start_date ?? null,
        v.end_date ?? null, v.annexure_type_id ?? null, inc.external_id, json(sources)],
      db,
    ))!;
    await saveInfo(db, c, created.id, inc.info);
    await audit(db, who, { action: 'batch.sync_create', entity: 'batch', recordId: created.id, after: { external_id: inc.external_id, ...v, program_id: inc.program_id, sync_log_id: logId } });
    return { outcome: 'created' as Outcome, conflicts: 0 };
  }

  await saveInfo(db, c, b.id, inc.info);
  if (b.status === 'CANCELLED') return { outcome: 'unchanged' as Outcome, conflicts: 0 };

  const set: Partial<Record<Field | 'program_id', unknown>> = {};
  const sources: Record<string, string> = { ...b.field_sources, ...(inc.info.centre_id ? { centre_id: 'API' } : {}) };
  if (b.centre_id && inc.info.centre_id && b.centre_id !== inc.info.centre_id)
    await audit(db, who, { action: 'batch.centre_from_api', entity: 'batch', recordId: b.id, before: { centre_id: b.centre_id }, after: { centre_id: inc.info.centre_id, sync_log_id: logId } });
  let conflicts = 0;
  /* The students are kept in the system a batch starts in: its number counts, also after approval (OPEN_QUESTIONS Q-50). */
  let students: number | null = null;
  /* It has just ended where it started: its last end date is final there, so it is taken over here too (Q-54). */
  const ending = c.auto_start && !!inc.info.external_ended_at && !b.external_ended_at;
  let end: string | null = null;
  for (const f of FIELDS) {
    if (!(f in inc.values)) continue;
    const api = inc.values[f];
    if (b[f] === api) continue;
    if (f === 'approved_quantity' && c.auto_start && typeof api === 'number' && api > 0 && (b.status === 'DRAFT' || api <= (b.batch_quantity ?? 0))) {
      sources[f] = 'API';
      if (b.status === 'DRAFT') set[f] = api;
      else students = api;
      continue;
    }
    if (f === 'end_date' && ending && typeof api === 'string' && (!b.start_date || api >= b.start_date)) {
      sources[f] = 'API';
      if (b.status === 'DRAFT') {
        set[f] = api;
        await settle(db, b.id, f);
      } else end = api;
      continue;
    }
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
  if (students !== null) await takeStudents(db, who, c, b, students, sources, logId);
  const ended = ending && b.status === 'APPROVED';
  if (ended) await takeEnd(db, who, c, b, end, inc.info.external_ended_at!, sources, logId);
  const keys = Object.keys(set) as (Field | 'program_id')[];
  if (keys.length) {
    const assignments = keys.map((k, i) => `${k} = $${i + 3}`);
    await db.query(
      `UPDATE batches SET ${[...assignments, 'field_sources = $2::jsonb', 'last_synced_at = now()', 'updated_at = now()'].join(', ')} WHERE id = $1`,
      [b.id, json(sources), ...keys.map((k) => set[k])],
    );
    const before = Object.fromEntries(keys.map((k) => [k, b[k]]));
    await audit(db, who, {
      action: 'batch.sync_update',
      entity: 'batch',
      recordId: b.id,
      before,
      after: { ...set, sync_log_id: logId },
    });
    return { outcome: 'updated' as Outcome, conflicts };
  }
  return { outcome: (students !== null || ended ? 'updated' : 'unchanged') as Outcome, conflicts };
}

/* An open difference whose value has been taken over is settled. */
const settle = (db: Db, batchId: string, field: Field) =>
  db.query(
    "UPDATE batch_sync_conflicts SET status = 'ACCEPTED', resolved_at = now(), resolution_note = 'Taken over by the system' WHERE batch_id = $1 AND field = $2 AND status = 'OPEN'",
    [batchId, field],
  );

/*
 * End batch in the system it started in: taken over at once, with the end date given there. Which invoices that releases is up to
 * the Annexure of the batch: the milestones it puts on the end (domain/milestones/dates.ts, onBatchEnd) have waited for this and
 * now follow the real end date, with the verifications that Annexure asks for. Issued invoices stay as they are.
 */
async function takeEnd(db: Db, who: By | null, c: ApiConfigRow, b: Local, end: string | null, endedAt: string, sources: Record<string, string>, logId: string) {
  if (end) {
    await db.query('UPDATE batches SET end_date = $2, field_sources = $3::jsonb, updated_at = now() WHERE id = $1', [b.id, end, json(sources)]);
    await settle(db, b.id, 'end_date');
  }
  await audit(db, who, {
    action: 'batch.end_from_api', entity: 'batch', recordId: b.id, before: { end_date: b.end_date, external_ended_at: null },
    after: { end_date: end ?? b.end_date, external_ended_at: endedAt, sync_log_id: logId }, reason: `The batch ended in ${c.name}`,
  });
  await refreshBatch(db, b.id);
  const list = await rows<Pick<MilestoneTerms, 'code' | 'name' | 'percentage' | 'eligibility_type' | 'date_method' | 'date_value'> & { expected_date: string | null; status: string; invoiced: boolean }>(
    `SELECT m.code, m.name, m.percentage::text, m.eligibility_type, m.date_method, m.date_value::text, m.expected_date, m.status,
            EXISTS (SELECT 1 FROM invoices i WHERE i.milestone_id = m.id AND i.status = 'ISSUED') AS invoiced
     FROM batch_milestones m WHERE m.batch_id = $1 ORDER BY m.sequence`,
    [b.id],
    db,
  );
  let before = false;
  const released = list.filter((m) => {
    before = onBatchEnd(m, before) && !m.invoiced;
    return before && m.status !== 'NOT_ELIGIBLE';
  });
  const annexure = (await one<{ name: string }>('SELECT name FROM annexure_types WHERE id = $1', [b.annexure_type_id], db))?.name ?? 'its Annexure';
  await notify(db, {
    kind: 'BATCH_ENDED',
    key: `ended:${b.id}`,
    title: `${batchText(b, 'A batch')} ended on ${displayDate(end ?? b.end_date)}`,
    body: released.length
      ? `By ${annexure}: ${released.map((m) => `${m.code} ${m.name} (${Number(m.percentage)}%)${m.expected_date ? ` from ${displayDate(m.expected_date)}` : ''}`).join('; ')}.`
      : `${annexure} has no milestone left that depends on the end of the batch.`,
    batchId: b.id,
  });
}

/*
 * Another number of students for a batch that runs here: taken over at once. Milestones without an invoice follow (logged, with
 * their amounts) unless a user set their count; issued invoices stay as they are.
 */
async function takeStudents(db: Db, who: By | null, c: ApiConfigRow, b: Local, students: number, sources: Record<string, string>, logId: string) {
  await db.query('UPDATE batches SET approved_quantity = $2, field_sources = $3::jsonb, updated_at = now() WHERE id = $1', [b.id, students, json(sources)]);
  await settle(db, b.id, 'approved_quantity');
  await audit(db, who, {
    action: 'batch.students_from_api', entity: 'batch', recordId: b.id, before: { approved_quantity: b.approved_quantity },
    after: { approved_quantity: students, sync_log_id: logId }, reason: `The number of students changed in ${c.name}`,
  });
  await refreshCounts(db, null, b.id, `The number of students changed in ${c.name}`);
  await notify(db, {
    kind: 'STUDENTS_CHANGED',
    key: `students:${b.id}:${logId}`,
    title: `${batchText(b, 'A batch')} now has ${students} student${students === 1 ? '' : 's'} (${b.approved_quantity ?? 'not known'} before)`,
    body: `Taken over from ${c.name}. Milestones without an invoice follow, unless a user set their count. Issued invoices stay as they are.`,
    batchId: b.id,
  });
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

/* What was recognised in an answer becomes the setting of the connection, unless somebody entered a batch id meanwhile. */
export const keepRecognised = (who: By | null, c: ApiConfigRow, r: Recognised) =>
  database().transaction(async (tx) => {
    const kept = await one(
      `UPDATE api_configurations SET records_path = $2, field_mapping = $3::jsonb, date_format = $4, updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL AND field_mapping->>'external_id' IS NULL RETURNING id`,
      [c.id, r.records_path, json(r.field_mapping), r.date_format],
      tx,
    );
    if (!kept) return;
    await audit(tx, who, {
      action: 'api_config.recognise', entity: 'api_configuration', recordId: c.id,
      before: { records_path: c.records_path, field_mapping: c.field_mapping, date_format: c.date_format }, after: { ...r }, reason: 'Recognised from the answer of the API',
    });
  });

async function run(connection: ApiConfigRow, trigger: 'MANUAL' | 'SCHEDULED', who: By | null): Promise<SyncResult> {
  const db = database();
  let c = connection;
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
    const { records, recognised } = await fetchRecords(c);
    if (recognised) {
      await keepRecognised(who, c, recognised);
      c = { ...c, ...recognised };
      if (c.auto_start && !c.field_mapping.started_at)
        note({ record: 'All', level: 'warning', message: 'No field of the answer was recognised as the moment a batch started, so no batch goes on by itself. Enter it on the connection under "More settings"' });
    }
    result.records_received = records.length;
    const seen = new Set<string>();
    const unsure = unsureCentres(c, records);
    for (const [i, record] of records.entries()) {
      const label = (() => {
        const p = c.field_mapping.external_id;
        const v = p ? pathValue(record, p) : undefined;
        return present(v) && (typeof v === 'string' || typeof v === 'number') ? str(v).slice(0, 120) : `#${i + 1}`;
      })();
      const warnings: string[] = [];
      try {
        const r = await db.transaction((tx) => handle(tx, who, c, record, log.id, (m) => warnings.push(m), seen, unsure));
        result[r.outcome] += 1;
        result.conflicts += r.conflicts;
        for (const w of warnings) note({ record: label, level: 'warning', message: w });
      } catch (err) {
        result.skipped += 1;
        const constraint = violated(err);
        const message =
          err instanceof Skip
            ? err.message
            : constraint === 'uq_batches_external'
              ? 'A batch with this batch id already exists'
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
  /* A scheduled run that found nothing new is in the sync log only. */
  if (trigger === 'SCHEDULED' && !result.created && !result.updated && !result.conflicts) return result;
  await audit(db, who, {
    action: 'api.sync',
    entity: 'api_configuration',
    recordId: c.id,
    after: { log_id: log.id, trigger, status: result.status, created: result.created, updated: result.updated, skipped: result.skipped, conflicts: result.conflicts },
  });
  return result;
}

export const CONFIG_COLUMNS = `id, name, base_url, endpoint, http_method, auth_type, auth_header_name, credentials_encrypted, request_params,
  records_path, field_mapping, date_format, timeout_ms, auto_start`;

/* Runs one synchronization of a configuration (one at a time per configuration). */
export async function syncConfiguration(configId: string, trigger: 'MANUAL' | 'SCHEDULED', who: By | null): Promise<SyncResult> {
  const c = await one<ApiConfigRow & { is_enabled: boolean }>(
    `SELECT ${CONFIG_COLUMNS}, is_enabled FROM api_configurations WHERE id = $1 AND deleted_at IS NULL`,
    [configId],
  );
  if (!c) throw AppError.notFound('API configuration not found');
  if (trigger === 'SCHEDULED' && !c.is_enabled) throw AppError.state('This API configuration is switched off.');
  const r = await withJobLock(database(), `api-sync:${configId}`, Math.ceil(c.timeout_ms / 1000) + 600, () => run(c, trigger, who));
  if (!r.ran) throw AppError.conflict('A synchronization of this configuration is already running.');
  /* What has just arrived goes on at once. */
  if (r.result.created || r.result.updated)
    await advanceBatches(who).catch((err) => logger.error({ err }, 'taking the new batches over failed; the scheduled job tries again'));
  return r.result;
}

/* The scheduled job: every enabled configuration whose sync frequency has passed. */
export async function syncDueConfigurations(): Promise<{ synced: number; failed: number; busy: number }> {
  const due = await rows<{ id: string }>(
    `SELECT id FROM api_configurations
     WHERE deleted_at IS NULL AND is_enabled AND sync_frequency_minutes IS NOT NULL
       AND (last_checked_at IS NULL OR last_checked_at <= now() - make_interval(mins => sync_frequency_minutes) + interval '20 seconds')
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
