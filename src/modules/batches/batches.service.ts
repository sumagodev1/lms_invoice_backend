import { database, json, one, rows, transaction, type Db } from '../../db/database';
import { workflowOf } from '../../domain/invoicing';
import { needsPlacement } from '../../domain/invoicing/workflow';
import { lockBatchOf } from '../../domain/locks';
import { checkRow } from '../config/annexure-rows.service';
import { checkFee, type FeeInput } from '../config/financial.service';
import { cancelIn, issueIn, logRegenerated, refreshCounts } from '../invoices/invoices.service';
import { receivedSql } from '../invoices/received';
import { annexureOfCourse } from './start';
import { centreFromSql, endFromSql, studentsFromSql } from './source-system';
import { initializeFinancialWorkflow, PROBLEM_TEXT, refreshBatch, resolveTerms, reviseTerms, type Terms } from '../../domain/milestones/engine';
import type { MilestoneTerms } from '../../domain/milestones/types';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { pageMeta } from '../../http/respond';
import { audit, changes, CHANGES_ONLY } from '../../lib/audit';
import { removeFile } from '../../lib/storage';
import { getSettings } from '../settings/settings';

/*
 * Batches (PRD §4). A batch comes from the third-party API or is entered by hand; either way it exists once (unique per course
 * by name, and by the third-party id). Draft → Approved (the financial workflow starts: snapshot + milestones) → Cancelled.
 * `field_sources` records, per field, whether the value came from the API or was entered by hand (§4.6).
 *
 * After approval the financial terms are fixed: program, course, Annexure and the original batch quantity cannot change
 * (BR-04, §9.5.2); the approved quantity, dates, name, centre, client PO number and remarks can, with a reason.
 */
export interface BatchInput {
  program_id: string;
  course_id: string;
  centre_id?: string | null;
  name: string;
  batch_quantity: number;
  approved_quantity?: number | null;
  start_date: string;
  end_date: string;
  annexure_type_id: string;
  client_po_number?: string | null;
  client_po_line_item?: string | null;
  client_po_date?: string | null;
  engagement_order?: string | null;
  client_id?: string | null;
  remarks?: string | null;
}

type Field = keyof BatchInput;
const AFTER_APPROVAL: Field[] = ['name', 'centre_id', 'approved_quantity', 'start_date', 'end_date', 'client_po_number', 'client_po_line_item', 'client_po_date', 'engagement_order', 'client_id', 'remarks'];

interface BatchRow {
  id: string;
  program_id: string | null;
  program_name: string | null;
  course_id: string | null;
  course_name: string | null;
  course_code: string | null;
  name: string | null;
  batch_quantity: number | null;
  approved_quantity: number | null;
  students_from: string | null;
  start_date: string | null;
  end_date: string | null;
  annexure_type_id: string | null;
  /* The row of the Annexure table it follows; null: the terms of the whole Annexure. */
  annexure_row_id: string | null;
  annexure_code: string | null;
  annexure_name: string | null;
  client_po_number: string | null;
  client_po_line_item: string | null;
  client_po_date: string | null;
  engagement_order: string | null;
  client_id: string | null;
  client_name: string | null;
  status: 'DRAFT' | 'APPROVED' | 'CANCELLED';
  approved_at: Date | null;
  approved_by_name: string | null;
  cancelled_at: Date | null;
  cancel_reason: string | null;
  source: 'API' | 'MANUAL';
  external_id: string | null;
  field_sources: Record<string, string>;
  last_synced_at: Date | null;
  /* When a person configured it in Started Courses (Q-65); only for a batch from the API. */
  configured_at: Date | null;
  remarks: string | null;
  /* As the other system has them. */
  external_code: string | null;
  external_course: { id: string | null; code: string | null; name: string | null } | null;
  external_started_at: Date | null;
  external_ended_at: Date | null;
  /* The system that says when the batch has ended. */
  end_from: string | null;
  centre_id: string | null;
  centre_code: string | null;
  centre_name: string | null;
  district_name: string | null;
  centre_from: string | null;
  open_conflicts: number;
  snapshot_revision: number | null;
  milestones: { code: string; name: string; percentage: string; status: string; can_generate: boolean; invoice_quantity: number; expected_date: string | null }[];
  created_at: Date;
  updated_at: Date;
}

const SELECT = `SELECT b.id, b.program_id, p.name AS program_name, b.course_id, c.name AS course_name, c.code AS course_code, b.name,
    b.batch_quantity, b.approved_quantity, b.start_date, b.end_date, b.annexure_type_id, b.annexure_row_id, t.code AS annexure_code, t.name AS annexure_name,
    b.client_po_number, b.client_po_line_item, b.client_po_date, b.engagement_order, b.client_id, cl.name AS client_name, b.status, b.approved_at, ua.name AS approved_by_name, b.cancelled_at, b.cancel_reason, b.source, b.external_id,
    b.field_sources, b.last_synced_at, b.configured_at, b.remarks, b.external_code, b.external_course, b.external_started_at, b.external_ended_at,
    b.centre_id, ce.code AS centre_code, ce.name AS centre_name, ce.district_name,
    ${studentsFromSql('b')} AS students_from, ${endFromSql('b')} AS end_from, ${centreFromSql('b')} AS centre_from,
    (SELECT count(*) FROM batch_sync_conflicts x WHERE x.batch_id = b.id AND x.status = 'OPEN')::int AS open_conflicts,
    (SELECT max(s.revision) FROM batch_financial_snapshots s WHERE s.batch_id = b.id) AS snapshot_revision,
    coalesce((SELECT json_agg(json_build_object('code', m.code, 'name', m.name, 'percentage', m.percentage::text, 'status', m.status,
        'can_generate', m.can_generate, 'invoice_quantity', m.invoice_quantity, 'expected_date', m.expected_date) ORDER BY m.sequence)
      FROM batch_milestones m WHERE m.batch_id = b.id), '[]') AS milestones,
    b.created_at, b.updated_at
  FROM batches b
  LEFT JOIN programs p ON p.id = b.program_id
  LEFT JOIN courses c ON c.id = b.course_id
  LEFT JOIN annexure_types t ON t.id = b.annexure_type_id
  LEFT JOIN users ua ON ua.id = b.approved_by
  LEFT JOIN clients cl ON cl.id = b.client_id
  LEFT JOIN centres ce ON ce.id = b.centre_id
  WHERE b.deleted_at IS NULL`;

const unique = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    const c = violated(err);
    if (c === 'uq_batches_name') throw AppError.duplicate('This course already has a batch with this name');
    if (c === 'uq_batches_external') throw AppError.duplicate('A batch with this batch id already exists');
    throw err;
  });

export async function getBatchRow(id: string, db?: Db): Promise<BatchRow> {
  const b = await one<BatchRow>(`${SELECT} AND b.id = $1`, [id], db);
  if (!b) throw AppError.notFound('Batch not found');
  return b;
}

/* The full batch: its terms, milestones, verifications and open conflicts. */
export async function getBatch(id: string, db?: Db) {
  const b = await getBatchRow(id, db);
  const snapshot = await one<{ id: string; revision: number; terms: Terms; reason: string | null; created_at: Date }>(
    'SELECT id, revision, terms, reason, created_at FROM batch_financial_snapshots WHERE batch_id = $1 ORDER BY revision DESC LIMIT 1',
    [id],
    db,
  );
  const own = await rows<MilestoneTerms & { annexure: Terms['annexure'] }>(
    `SELECT s.terms->'annexure' AS annexure, m.id, m.sequence, m.code, m.name, m.description, m.percentage::text, m.eligibility_type, m.eligibility_condition,
            m.date_method, m.date_value::text, m.fixed_date, m.expected_date, m.required_verifications, m.required_documents,
            m.requires_approval, m.placement_threshold::text, m.not_payable_after_days, m.payment_terms_days, m.invoice_quantity,
            m.invoice_quantity_source, m.status, m.can_generate, m.blockers, m.not_eligible, m.not_eligible_reason, m.not_eligible_at,
            u.name AS not_eligible_by_name, m.status_refreshed_at
     FROM batch_milestones m JOIN batch_financial_snapshots s ON s.id = m.snapshot_id
     LEFT JOIN users u ON u.id = m.not_eligible_by WHERE m.batch_id = $1 ORDER BY m.sequence`,
    [id],
    db,
  );
  /* needs_placement: whether it waits for the placement of the batch, by the terms of the batch itself. */
  const milestones = own.map(({ annexure, ...m }) => ({ ...m, needs_placement: needsPlacement(workflowOf(annexure).rules, m) }));
  const conflicts = await rows(
    `SELECT id, field, local_value, api_value, detected_at FROM batch_sync_conflicts WHERE batch_id = $1 AND status = 'OPEN' ORDER BY detected_at`,
    [id],
    db,
  );
  let terms_problem: string | null = null;
  /* Payment terms newer than those it has, which it gets only when they are asked for (revise). */
  let newest_terms: Pick<Terms, 'milestone_set' | 'milestones'> | null = null;
  if (b.status === 'APPROVED') {
    const raw = await one<Parameters<typeof resolveTerms>[1]>(
      'SELECT id, status, program_id, course_id, name, batch_quantity, approved_quantity, start_date, end_date, annexure_type_id, annexure_row_id FROM batches WHERE id = $1',
      [id],
      db,
    );
    const was = snapshot?.terms.financial;
    const r = await resolveTerms(db ?? database(), raw!, was?.own_fee ? was : null);
    if (!snapshot) terms_problem = 'problem' in r ? PROBLEM_TEXT[r.problem] : null;
    else if (!('problem' in r) && r.terms.milestone_set.id !== snapshot.terms.milestone_set.id) newest_terms = { milestone_set: r.terms.milestone_set, milestones: r.terms.milestones };
  }
  const purchase_orders = await rows(
    `SELECT id, po_number, po_date, status, quantity, total_amount::text, template_version, created_at, cancelled_at, cancel_reason
     FROM purchase_orders WHERE batch_id = $1 ORDER BY created_at DESC`,
    [id],
    db,
  );
  /* Those in force: another Annexure cancels them, which a payment prevents. */
  const invoices = await rows<{ id: string; invoice_number: string; milestone_code: string; has_payment: boolean }>(
    `SELECT i.id, i.invoice_number, m.code AS milestone_code,
            ${receivedSql('i')} > 0 AS has_payment
     FROM invoices i JOIN batch_milestones m ON m.id = i.milestone_id WHERE i.batch_id = $1 AND i.status = 'ISSUED' ORDER BY m.sequence`,
    [id],
    db,
  );
  return { ...b, snapshot, milestones, conflicts, terms_problem, newest_terms, purchase_orders, invoices };
}

async function checkRefs(db: Db, v: Partial<BatchInput>, errors: { field: string; message: string }[]) {
  if (v.program_id) {
    const p = await one<{ is_active: boolean }>('SELECT is_active FROM programs WHERE id = $1 AND deleted_at IS NULL', [v.program_id], db);
    if (!p) errors.push({ field: 'body.program_id', message: 'Choose an existing program' });
    else if (!p.is_active) errors.push({ field: 'body.program_id', message: 'This program is switched off' });
  }
  if (v.course_id) {
    const c = await one<{ is_active: boolean; program_id: string }>('SELECT is_active, program_id FROM courses WHERE id = $1 AND deleted_at IS NULL', [v.course_id], db);
    if (!c) errors.push({ field: 'body.course_id', message: 'Choose an existing course' });
    else if (!c.is_active) errors.push({ field: 'body.course_id', message: 'This course is switched off' });
    else if (v.program_id && c.program_id !== v.program_id) errors.push({ field: 'body.course_id', message: 'The course is not of the chosen program' });
  }
  if (v.centre_id) {
    const ce = await one<{ is_active: boolean }>('SELECT is_active FROM centres WHERE id = $1 AND deleted_at IS NULL', [v.centre_id], db);
    if (!ce) errors.push({ field: 'body.centre_id', message: 'Choose an existing centre' });
    else if (!ce.is_active) errors.push({ field: 'body.centre_id', message: 'This centre is switched off' });
  }
  if (v.client_id) {
    const cl = await one<{ is_active: boolean }>('SELECT is_active FROM clients WHERE id = $1', [v.client_id], db);
    if (!cl) errors.push({ field: 'body.client_id', message: 'Choose an existing client' });
    else if (!cl.is_active) errors.push({ field: 'body.client_id', message: 'This client is switched off' });
  }
  if (v.annexure_type_id) {
    const t = await one<{ is_active: boolean }>('SELECT is_active FROM annexure_types WHERE id = $1', [v.annexure_type_id], db);
    if (!t) errors.push({ field: 'body.annexure_type_id', message: 'Choose an Annexure type' });
    else if (!t.is_active) errors.push({ field: 'body.annexure_type_id', message: 'This Annexure type is switched off' });
  }
}

/* A batch typed in here again although the API has already brought it; two batches of an API may share a name (Q-26). */
async function checkNotFromApi(db: Db, courseId: string | null, name: string | null) {
  if (await one('SELECT 1 FROM batches WHERE course_id = $1 AND lower(name) = lower($2) AND external_id IS NOT NULL AND deleted_at IS NULL', [courseId, name], db))
    throw AppError.duplicate('This course already has a batch with this name');
}

function checkValues(v: Partial<BatchInput>, errors: { field: string; message: string }[]) {
  if (v.start_date && v.end_date && v.end_date < v.start_date)
    errors.push({ field: 'body.end_date', message: 'Batch end date cannot be earlier than the start date' });
  if (v.approved_quantity != null && v.batch_quantity != null && v.approved_quantity > v.batch_quantity)
    errors.push({ field: 'body.approved_quantity', message: 'Approved candidates cannot be more than the batch quantity' });
}

/* PRD §4.4: what an Approved batch must have. */
function missing(b: BatchRow): string[] {
  const need: [string, unknown][] = [
    ['Program', b.program_id],
    ['Course', b.course_id],
    ['Batch name', b.name],
    ['Batch quantity', b.batch_quantity],
    ['Start date', b.start_date],
    ['End date', b.end_date],
    ['Annexure type', b.annexure_type_id],
  ];
  return need.filter(([, v]) => v == null).map(([k]) => k);
}

const lock = async (db: Db, id: string) => {
  const r = await one<{ status: string }>('SELECT status FROM batches WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [id], db);
  if (!r) throw AppError.notFound('Batch not found');
  return r.status;
};

export interface BatchQuery {
  page: number;
  limit: number;
  search?: string;
  program_id?: string;
  course_id?: string;
  centre_id?: string;
  annexure_type_id?: string;
  status?: string;
  source?: string;
  conflicts?: boolean;
}

export const batchesService = {
  async list(q: BatchQuery) {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.search) add(`(lower(b.name) LIKE ? OR lower(coalesce(b.external_id, '')) LIKE ? OR lower(coalesce(b.external_code, '')) LIKE ? OR lower(c.name) LIKE ? OR lower(coalesce(ce.name, '')) LIKE ?)`, `%${q.search.toLowerCase()}%`);
    if (q.program_id) add('b.program_id = ?', q.program_id);
    if (q.course_id) add('b.course_id = ?', q.course_id);
    if (q.centre_id) add('b.centre_id = ?', q.centre_id);
    if (q.annexure_type_id) add('b.annexure_type_id = ?', q.annexure_type_id);
    if (q.status) add('b.status = ?', q.status);
    if (q.source) add('b.source = ?', q.source);
    if (q.conflicts) where.push(`EXISTS (SELECT 1 FROM batch_sync_conflicts x WHERE x.batch_id = b.id AND x.status = 'OPEN')`);
    const filter = where.length ? ` AND ${where.join(' AND ')}` : '';
    const total = (await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM batches b LEFT JOIN courses c ON c.id = b.course_id LEFT JOIN centres ce ON ce.id = b.centre_id WHERE b.deleted_at IS NULL${filter}`,
      params,
    ))!.n;
    params.push(q.limit, (q.page - 1) * q.limit);
    const data = await rows<BatchRow>(
      `${SELECT}${filter} ORDER BY b.start_date DESC NULLS LAST, lower(b.name), b.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { data, meta: pageMeta(q.page, q.limit, total) };
  },

  get: (id: string) => getBatch(id),

  create(who: By, given: Omit<BatchInput, 'annexure_type_id'> & { annexure_type_id?: string }) {
    return unique(() =>
      transaction(async (tx) => {
        const errors: { field: string; message: string }[] = [];
        const annexure = given.annexure_type_id ?? (await annexureOfCourse(tx, given.course_id, given.start_date));
        if (!annexure) errors.push({ field: 'body.annexure_type_id', message: 'Choose the Annexure: the course does not have exactly one configured for this start date' });
        const body: BatchInput = { ...given, annexure_type_id: annexure ?? '' };
        checkValues(body, errors);
        await checkRefs(tx, body, errors);
        if (errors.length) throw AppError.validation(errors);
        await checkNotFromApi(tx, body.course_id, body.name);
        const sources = Object.fromEntries(
          (['program_id', 'course_id', 'centre_id', 'name', 'batch_quantity', 'approved_quantity', 'start_date', 'end_date', 'annexure_type_id'] as const)
            .filter((k) => body[k] != null)
            .map((k) => [k, 'MANUAL']),
        );
        const r = (await one<{ id: string }>(
          `INSERT INTO batches (program_id, course_id, name, batch_quantity, approved_quantity, start_date, end_date, annexure_type_id,
             client_po_number, client_po_line_item, client_id, remarks, source, field_sources, created_by, updated_by, centre_id, client_po_date, engagement_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'MANUAL', $13::jsonb, $14, $14, $15, $16, $17) RETURNING id`,
          [
            body.program_id, body.course_id, body.name, body.batch_quantity, body.approved_quantity ?? null, body.start_date, body.end_date,
            body.annexure_type_id, body.client_po_number ?? null, body.client_po_line_item ?? null, body.client_id ?? null, body.remarks ?? null,
            json(sources), who.id, body.centre_id ?? null, body.client_po_date ?? null, body.engagement_order ?? null,
          ],
          tx,
        ))!;
        const b = await getBatchRow(r.id, tx);
        await audit(tx, who, { action: 'batch.create', entity: 'batch', recordId: r.id, after: b });
        return getBatch(r.id, tx);
      }),
    );
  },

  /* mayRevise: whether the user may change the terms of a configured batch, so also its Annexure here (Q-58). */
  update(who: By, id: string, body: Partial<BatchInput>, reason: string | undefined, mayRevise: boolean) {
    return unique(() =>
      transaction(async (tx) => {
        const status = await lock(tx, id);
        const before = await getBatchRow(id, tx);
        if (status === 'CANCELLED') throw AppError.state('A cancelled batch cannot be changed.');
        const fields = (Object.keys(body) as Field[]).filter((k) => body[k] !== undefined);
        const otherAnnexure = status === 'APPROVED' && Boolean(before.snapshot_revision && body.annexure_type_id && body.annexure_type_id !== before.annexure_type_id);
        if (status === 'APPROVED') {
          const locked = fields.filter((f) => !AFTER_APPROVAL.includes(f) && !(f === 'annexure_type_id' && before.snapshot_revision));
          if (locked.length)
            throw AppError.state(
              before.snapshot_revision
                ? `The invoicing of this batch is already configured, so these are read only: ${locked.join(', ')}. Use Change configuration for its fee.`
                : `After approval these cannot change: ${locked.join(', ')}. Program, course, Annexure and the original quantity are part of the financial terms.`,
            );
          if (!reason) throw AppError.validation([{ field: 'body.reason', message: 'Give a reason for changing an approved batch' }]);
          if (otherAnnexure && !mayRevise) throw AppError.forbidden();
        }
        const next = {
          program_id: body.program_id ?? before.program_id,
          course_id: body.course_id ?? before.course_id,
          centre_id: body.centre_id === undefined ? before.centre_id : body.centre_id,
          name: body.name ?? before.name,
          batch_quantity: body.batch_quantity ?? before.batch_quantity,
          approved_quantity: body.approved_quantity === undefined ? before.approved_quantity : body.approved_quantity,
          start_date: body.start_date ?? before.start_date,
          end_date: body.end_date ?? before.end_date,
          annexure_type_id: body.annexure_type_id ?? before.annexure_type_id,
          client_po_number: body.client_po_number === undefined ? before.client_po_number : body.client_po_number,
          client_po_line_item: body.client_po_line_item === undefined ? before.client_po_line_item : body.client_po_line_item,
          client_po_date: body.client_po_date === undefined ? before.client_po_date : body.client_po_date,
          engagement_order: body.engagement_order === undefined ? before.engagement_order : body.engagement_order,
          client_id: body.client_id === undefined ? before.client_id : body.client_id,
          remarks: body.remarks === undefined ? before.remarks : body.remarks,
        };
        const errors: { field: string; message: string }[] = [];
        if (before.students_from && next.approved_quantity !== before.approved_quantity)
          errors.push({ field: 'body.approved_quantity', message: `The number of students is kept in ${before.students_from}: change it there. The count of one invoice can be changed in Course Invoicing` });
        if (before.centre_from && next.centre_id !== before.centre_id)
          errors.push({ field: 'body.centre_id', message: `The centre is kept in ${before.centre_from}: change it there` });
        checkValues(next as Partial<BatchInput>, errors);
        await checkRefs(tx, { program_id: next.program_id ?? undefined, course_id: body.course_id || body.program_id ? (next.course_id ?? undefined) : undefined, annexure_type_id: body.annexure_type_id, client_id: body.client_id ?? undefined, centre_id: next.centre_id !== before.centre_id ? next.centre_id : undefined }, errors);
        if (errors.length) throw AppError.validation(errors);
        if (!before.external_id && (next.course_id !== before.course_id || next.name?.toLowerCase() !== before.name?.toLowerCase()))
          await checkNotFromApi(tx, next.course_id, next.name);
        const sources = { ...before.field_sources };
        for (const f of fields) if (!['client_po_number', 'client_po_line_item', 'client_po_date', 'engagement_order', 'client_id', 'remarks'].includes(f) && !(f === 'centre_id' && before.centre_from)) sources[f] = 'MANUAL';
        await tx.query(
          `UPDATE batches SET program_id = $2, course_id = $3, name = $4, batch_quantity = $5, approved_quantity = $6, start_date = $7,
             end_date = $8, annexure_row_id = CASE WHEN annexure_type_id = $9 THEN annexure_row_id END, annexure_type_id = $9, client_po_number = $10, remarks = $11, field_sources = $12::jsonb,
             client_po_line_item = $14, client_id = $15, centre_id = $16, client_po_date = $17, engagement_order = $18, updated_at = now(), updated_by = $13
           WHERE id = $1`,
          [
            id, next.program_id, next.course_id, next.name, next.batch_quantity, next.approved_quantity, next.start_date, next.end_date,
            next.annexure_type_id, next.client_po_number, next.remarks, json(sources), who.id, next.client_po_line_item, next.client_id, next.centre_id, next.client_po_date, next.engagement_order,
          ],
        );
        const after = await getBatchRow(id, tx);
        const d = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
        delete d.before.milestones;
        delete d.after.milestones;
        delete d.before.updated_at;
        delete d.after.updated_at;
        /* Another Annexure is a new revision of the terms, which has a row of its own. */
        if (otherAnnexure) for (const k of ['annexure_type_id', 'annexure_row_id', 'annexure_code', 'annexure_name', 'field_sources']) { delete d.before[k]; delete d.after[k]; }
        if (Object.keys(d.after).length) await audit(tx, who, { action: 'batch.update', entity: 'batch', recordId: id, before: d.before, after: d.after, reason });
        if (otherAnnexure) {
          const r = await reviseTerms(tx, id, who, reason!);
          if ('problem' in r) throw AppError.state(PROBLEM_TEXT[r.problem]);
        }
        if (status === 'APPROVED') await refreshCounts(tx, who, id, reason!);
        return getBatch(id, tx);
      }),
    );
  },

  approve(who: By, id: string) {
    return transaction(async (tx) => {
      const status = await lock(tx, id);
      if (status !== 'DRAFT') throw AppError.state('Only a draft batch can be approved.');
      const b = await getBatchRow(id, tx);
      const gaps = missing(b);
      if (gaps.length) throw AppError.validation(gaps.map((g) => ({ message: `${g} is required before approval` })), 'The batch is incomplete');
      /* Q-65: every batch from the API is asked for its own Annexure and fee; approving it would take those of its course unasked. */
      if (b.source === 'API' && !b.configured_at) throw AppError.state('This batch is not configured yet. Configure it in Started Courses.');
      const errors: { field: string; message: string }[] = [];
      await checkRefs(tx, { program_id: b.program_id!, course_id: b.course_id!, annexure_type_id: b.annexure_type_id! }, errors);
      if (errors.length) throw AppError.validation(errors);
      await tx.query("UPDATE batches SET status = 'APPROVED', approved_at = now(), approved_by = $2, updated_at = now(), updated_by = $2 WHERE id = $1", [id, who.id]);
      await audit(tx, who, { action: 'batch.approve', entity: 'batch', recordId: id, before: { status: 'DRAFT' }, after: { status: 'APPROVED' } });
      const init = await initializeFinancialWorkflow(tx, id, who);
      return { batch: await getBatch(id, tx), financial: { initialized: init.initialized, problem: init.problem ? PROBLEM_TEXT[init.problem] : null } };
    });
  },

  cancel(who: By, id: string, reason: string) {
    return transaction(async (tx) => {
      const status = await lock(tx, id);
      if (status === 'CANCELLED') throw AppError.state('The batch is already cancelled.');
      await tx.query(
        "UPDATE batches SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3, updated_at = now(), updated_by = $2 WHERE id = $1",
        [id, who.id, reason],
      );
      await audit(tx, who, { action: 'batch.cancel', entity: 'batch', recordId: id, before: { status }, after: { status: 'CANCELLED' }, reason });
      await refreshBatch(tx, id);
      return getBatch(id, tx);
    });
  },

  remove(who: By, id: string) {
    return transaction(async (tx) => {
      const status = await lock(tx, id);
      if (status !== 'DRAFT') throw AppError.state('Only a draft batch can be deleted. Cancel it instead.');
      const b = await getBatchRow(id, tx);
      await tx.query('UPDATE batches SET deleted_at = now(), updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'batch.delete', entity: 'batch', recordId: id, before: b });
    });
  },

  initialize(who: By, id: string) {
    return transaction(async (tx) => {
      const status = await lock(tx, id);
      if (status !== 'APPROVED') throw AppError.state('Only an approved batch has a financial workflow.');
      const r = await initializeFinancialWorkflow(tx, id, who);
      if (r.problem) throw AppError.state(PROBLEM_TEXT[r.problem]);
      if (!r.initialized) throw AppError.state('The financial workflow of this batch has already started.');
      return getBatch(id, tx);
    });
  },

  /*
   * Changes the configuration of a batch whose invoicing is already configured (PRD §7.2, OPEN_QUESTIONS Q-58): to another
   * Annexure or row, or to another fee. It keeps its payment terms, also when newer ones are in force since, unless newest_terms asks for them (project owner, 2027-01-01). The fee is then that of this batch alone: its course keeps its own, for
   * every other batch. course_fee: back to the fee of the course. The engagement order is of the batch, not of its terms: changed alone,
   * it makes no new revision. cancel_invoices: another Annexure takes the place of the present one for the whole batch, so what is
   * issued by it is cancelled first; every one is named, so that none is cancelled that the user has not seen. reissue_invoices: the same under the present Annexure, each with a new invoice at
   * once on the new terms (project owner, 2026-12-29).
   */
  async revise(who: By, id: string, { reason, annexure_type_id, annexure_row_id, newest_terms, fee, course_fee, engagement_order, cancel_invoices, reissue_invoices }: { reason: string; annexure_type_id?: string; annexure_row_id?: string | null; newest_terms?: boolean; fee?: FeeInput; course_fee?: boolean; engagement_order?: string | null; cancel_invoices?: string[]; reissue_invoices?: string[] }) {
    /* The PDFs of invoices issued again: removed when nothing of it is kept. */
    const keys: string[] = [];
    return transaction(async (tx) => {
      const status = await lock(tx, id);
      if (status !== 'APPROVED') throw AppError.state('Only an approved batch can have its terms revised.');
      const b = await getBatchRow(id, tx);
      if (!b.snapshot_revision) throw AppError.state('The invoicing of this batch is not configured yet. Configure it in Started Courses.');
      const annexure = annexure_type_id ?? b.annexure_type_id!;
      /* Under another Annexure its row is chosen anew. */
      const row = annexure_row_id !== undefined ? annexure_row_id : annexure === b.annexure_type_id ? b.annexure_row_id : null;
      if (row && row !== b.annexure_row_id) await checkRow(tx, annexure, row);
      const cancelled: string[] = [];
      const again: { id: string; milestone_id: string }[] = [];
      const listed = cancel_invoices ?? reissue_invoices;
      if (listed) {
        if (cancel_invoices && annexure === b.annexure_type_id) throw AppError.validation([{ field: 'body.cancel_invoices', message: 'Invoices are cancelled here only for another Annexure' }]);
        if (reissue_invoices && annexure !== b.annexure_type_id) throw AppError.validation([{ field: 'body.reissue_invoices', message: 'Under another Annexure the invoices are cancelled and generated anew' }]);
        const issued = await rows<{ id: string; invoice_number: string; milestone_id: string }>(
          "SELECT i.id, i.invoice_number, i.milestone_id FROM invoices i JOIN batch_milestones m ON m.id = i.milestone_id WHERE i.batch_id = $1 AND i.status = 'ISSUED' ORDER BY m.sequence",
          [id],
          tx,
        );
        const named = new Set(listed);
        if (issued.length !== named.size || issued.some((i) => !named.has(i.id))) throw AppError.state('The invoices of this batch have changed meanwhile. Open the change again.');
        for (const i of issued) {
          await cancelIn(tx, who, i.id, reason);
          cancelled.push(i.invoice_number);
          if (reissue_invoices) again.push(i);
        }
      }
      /* The engagement order alone leaves the terms, unless an invoice issued again was still on earlier ones. */
      let terms = true;
      if (engagement_order !== undefined && engagement_order !== b.engagement_order) {
        await tx.query('UPDATE batches SET engagement_order = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [id, engagement_order, who.id]);
        await audit(tx, who, { action: 'batch.update', entity: 'batch', recordId: id, before: { engagement_order: b.engagement_order }, after: { engagement_order }, reason });
        if (annexure === b.annexure_type_id && row === b.annexure_row_id && !fee && !course_fee && !newest_terms)
          terms = Boolean(
            await one(
              'SELECT 1 FROM batch_milestones m JOIN batch_financial_snapshots s ON s.id = m.snapshot_id WHERE m.id = ANY($1::uuid[]) AND s.revision < (SELECT max(revision) FROM batch_financial_snapshots WHERE batch_id = $2)',
              [again.map((i) => i.milestone_id), id],
              tx,
            ),
          );
      }
      if (annexure !== b.annexure_type_id) {
        const errors: { field: string; message: string }[] = [];
        await checkRefs(tx, { annexure_type_id: annexure }, errors);
        if (errors.length) throw AppError.validation(errors);
        await tx.query(
          `UPDATE batches SET annexure_type_id = $2, field_sources = field_sources || '{"annexure_type_id": "MANUAL"}'::jsonb, updated_at = now(), updated_by = $3 WHERE id = $1`,
          [id, annexure, who.id],
        );
      }
      if (row !== b.annexure_row_id) await tx.query('UPDATE batches SET annexure_row_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [id, row, who.id]);
      if (fee) checkFee(fee, b.start_date!);
      if (terms) {
        const r = await reviseTerms(tx, id, who, reason, fee ? { ...fee, bid_reference: fee.bid_reference ?? null } : course_fee ? 'COURSE' : undefined, cancelled, newest_terms);
        if ('problem' in r) throw AppError.state(PROBLEM_TEXT[r.problem]);
      }
      for (const i of again) await logRegenerated(tx, who, i.id, (await issueIn(tx, who, i.milestone_id, keys)).id, reason);
      return getBatch(id, tx);
    }).catch(async (err) => {
      for (const key of keys) await removeFile(key);
      throw err;
    });
  },

  history: (id: string) =>
    rows(
      `SELECT id, action, entity, record_id, before, after, reason, user_name, created_at FROM audit_logs
       WHERE ((entity = 'batch' AND record_id = $1)
          OR (entity = 'batch_milestone' AND record_id IN (SELECT id::text FROM batch_milestones WHERE batch_id = $1::uuid))
          OR (entity = 'verification' AND record_id IN (SELECT id::text FROM milestone_verifications WHERE batch_id = $1::uuid))
          OR (entity = 'batch_conflict' AND record_id IN (SELECT id::text FROM batch_sync_conflicts WHERE batch_id = $1::uuid))
          OR (entity = 'invoice' AND record_id IN (SELECT id::text FROM invoices WHERE batch_id = $1::uuid))
          OR (entity = 'purchase_order' AND record_id IN (SELECT id::text FROM purchase_orders WHERE batch_id = $1::uuid)))
         AND ${CHANGES_ONLY}
       ORDER BY created_at DESC, id DESC LIMIT 500`,
      [id],
    ),
};

/* ── Conflicts between an API value and the value SARTHI keeps (PRD §4.6) ─────────────────────────────────────────── */
const ACCEPTABLE_AFTER_APPROVAL = ['name', 'start_date', 'end_date'];
/* The batch columns a difference can be about (the sync writes only these). */
const CONFLICT_FIELDS = ['name', 'course_id', 'batch_quantity', 'approved_quantity', 'start_date', 'end_date', 'annexure_type_id'];

export const conflictsService = {
  list: (q: { status?: string; batch_id?: string }) =>
    rows(
      `SELECT x.id, x.batch_id, b.name AS batch_name, b.external_code, b.status AS batch_status, c.name AS course_name, x.field, x.local_value, x.api_value,
              x.status, x.detected_at, x.resolved_at, u.name AS resolved_by_name, x.resolution_note
       FROM batch_sync_conflicts x JOIN batches b ON b.id = x.batch_id LEFT JOIN courses c ON c.id = b.course_id
       LEFT JOIN users u ON u.id = x.resolved_by
       WHERE ($1::text IS NULL OR x.status = $1) AND ($2::uuid IS NULL OR x.batch_id = $2)
       ORDER BY x.detected_at DESC LIMIT 500`,
      [q.status ?? null, q.batch_id ?? null],
    ),

  resolve(who: By, id: string, accept: boolean, note: string) {
    return unique(() =>
      transaction(async (tx) => {
        await lockBatchOf(tx, 'batch_sync_conflicts', id);
        const x = await one<{ batch_id: string; field: string; api_value: unknown; status: string }>(
          'SELECT batch_id, field, api_value, status FROM batch_sync_conflicts WHERE id = $1 FOR UPDATE',
          [id],
          tx,
        );
        if (!x) throw AppError.notFound('Conflict not found');
        if (x.status !== 'OPEN') throw AppError.state('This difference has already been reviewed.');
        if (!CONFLICT_FIELDS.includes(x.field)) throw AppError.state('Unknown field in this difference.');
        const status = await lock(tx, x.batch_id);
        if (accept) {
          if (status === 'CANCELLED') throw AppError.state('A cancelled batch cannot be changed.');
          if (status === 'APPROVED' && !ACCEPTABLE_AFTER_APPROVAL.includes(x.field))
            throw AppError.state('This value is part of the approved batch\'s financial terms and cannot take the API value. Dismiss it instead.');
          const before = await getBatchRow(x.batch_id, tx);
          const sources = { ...before.field_sources };
          if (x.field === 'course_id') {
            const v = x.api_value as { course_id: string; program_id: string };
            await tx.query('UPDATE batches SET course_id = $2, program_id = $3 WHERE id = $1', [x.batch_id, v.course_id, v.program_id]);
            sources.course_id = 'API';
            sources.program_id = 'API';
          } else {
            const next = { ...before, [x.field]: x.api_value } as unknown as Partial<BatchInput>;
            const errors: { field: string; message: string }[] = [];
            checkValues(next, errors);
            if (errors.length) throw AppError.validation(errors, 'The API value cannot be taken');
            await tx.query(`UPDATE batches SET ${x.field} = $2 WHERE id = $1`, [x.batch_id, x.api_value]);
            sources[x.field] = 'API';
          }
          await tx.query('UPDATE batches SET field_sources = $2::jsonb, updated_at = now(), updated_by = $3 WHERE id = $1', [x.batch_id, json(sources), who.id]);
        }
        await tx.query(
          'UPDATE batch_sync_conflicts SET status = $2, resolved_at = now(), resolved_by = $3, resolution_note = $4 WHERE id = $1',
          [id, accept ? 'ACCEPTED' : 'DISMISSED', who.id, note],
        );
        await audit(tx, who, {
          action: accept ? 'batch_conflict.accept' : 'batch_conflict.dismiss',
          entity: 'batch_conflict',
          recordId: id,
          after: { batch_id: x.batch_id, field: x.field, api_value: x.api_value },
          reason: note,
        });
        if (status === 'APPROVED') await refreshBatch(tx, x.batch_id);
        return getBatch(x.batch_id, tx);
      }),
    );
  },
};
