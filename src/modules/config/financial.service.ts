import { one, rows, transaction, type Db } from '../../db/database';
import { rateBreakup } from '../../domain/invoicing/calculation';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { audit, changes } from '../../lib/audit';
import { assertRange, dayBefore, overlapError, overlaps } from './common';

/*
 * Course financial configuration (PRD §5): the approved rate of a course under an Annexure, with GST, pricing method and
 * effective dates, in versions. A Draft can be edited; an Active or Inactive version never changes (a change is a new version).
 * Active versions of the same course and Annexure never overlap. Rates are entered by the Super Admin from the signed bid
 * (OPEN_QUESTIONS Q-24): nothing is imported or assumed. Existing batches keep the terms of their snapshot (§5.3).
 */
export interface FinancialInput {
  course_id: string;
  annexure_type_id: string;
  fee_per_student: string;
  fee_includes_gst: boolean;
  pricing_method: 'PER_CANDIDATE' | 'PER_MONTH' | 'PER_DAY';
  billing_units?: string | null;
  tax_treatment: 'TAXABLE' | 'EXEMPT' | 'NOT_APPLICABLE';
  gst_rate: string;
  milestone_config_set_id?: string | null;
  bid_reference?: string | null;
  effective_from: string;
  effective_to?: string | null;
  notes?: string | null;
}

interface FinancialRow {
  id: string;
  course_id: string;
  course_name: string;
  course_code: string | null;
  course_category: string | null;
  duration_value: number | null;
  duration_unit: string | null;
  program_id: string;
  program_name: string;
  annexure_type_id: string;
  annexure_code: string;
  annexure_name: string;
  version: number;
  fee_per_student: string;
  fee_includes_gst: boolean;
  pricing_method: string;
  billing_units: string | null;
  tax_treatment: string;
  gst_rate: string;
  milestone_config_set_id: string | null;
  milestone_config_name: string | null;
  bid_reference: string | null;
  effective_from: string;
  effective_to: string | null;
  status: 'DRAFT' | 'ACTIVE' | 'INACTIVE';
  activated_at: Date | null;
  notes: string | null;
  batches: number;
  created_at: Date;
  updated_at: Date;
}

const SELECT = `SELECT f.id, f.course_id, c.name AS course_name, c.code AS course_code, c.category AS course_category,
    c.duration_value, c.duration_unit, c.program_id, p.name AS program_name, f.annexure_type_id, t.code AS annexure_code,
    t.name AS annexure_name, f.version, f.fee_per_student::text, f.fee_includes_gst, f.pricing_method, f.billing_units::text,
    f.tax_treatment, f.gst_rate::text, f.milestone_config_set_id, s.name AS milestone_config_name, f.bid_reference,
    f.effective_from, f.effective_to, f.status, f.activated_at, f.notes,
    (SELECT count(*) FROM batch_financial_snapshots b WHERE b.financial_config_id = f.id)::int AS batches,
    f.created_at, f.updated_at
  FROM course_financial_configs f
  JOIN courses c ON c.id = f.course_id
  JOIN programs p ON p.id = c.program_id
  JOIN annexure_types t ON t.id = f.annexure_type_id
  LEFT JOIN milestone_config_sets s ON s.id = f.milestone_config_set_id`;

const withBreakup = (f: FinancialRow) => ({ ...f, rate: rateBreakup(f) });

export async function getFinancial(id: string, db?: Db) {
  const f = await one<FinancialRow>(`${SELECT} WHERE f.id = $1`, [id], db);
  if (!f) throw AppError.notFound('Financial configuration not found');
  return withBreakup(f);
}

function checkInput(b: Pick<FinancialInput, 'pricing_method' | 'billing_units' | 'tax_treatment' | 'gst_rate' | 'fee_includes_gst' | 'effective_from' | 'effective_to'>) {
  assertRange(b.effective_from, b.effective_to);
  const errors: { field: string; message: string }[] = [];
  if (b.pricing_method !== 'PER_CANDIDATE' && !b.billing_units)
    errors.push({ field: 'body.billing_units', message: 'Give the number of months or days billed per student' });
  if (b.pricing_method === 'PER_CANDIDATE' && b.billing_units)
    errors.push({ field: 'body.billing_units', message: 'Billing units apply only to per-month or per-day pricing' });
  if (b.tax_treatment !== 'TAXABLE' && Number(b.gst_rate) !== 0)
    errors.push({ field: 'body.gst_rate', message: 'GST rate must be 0 when GST is exempt or not applicable' });
  if (b.tax_treatment !== 'TAXABLE' && b.fee_includes_gst)
    errors.push({ field: 'body.fee_includes_gst', message: 'A rate cannot include GST when GST is exempt or not applicable' });
  if (errors.length) throw AppError.validation(errors);
}

async function checkRefs(db: Db, courseId: string, annexureId: string, setId: string | null | undefined) {
  const c = await one<{ program_id: string }>('SELECT program_id FROM courses WHERE id = $1 AND deleted_at IS NULL', [courseId], db);
  if (!c) throw AppError.validation([{ field: 'body.course_id', message: 'Choose an existing course' }]);
  const t = await one('SELECT 1 FROM annexure_types WHERE id = $1', [annexureId], db);
  if (!t) throw AppError.validation([{ field: 'body.annexure_type_id', message: 'Choose an Annexure type' }]);
  if (setId) {
    const s = await one<{ annexure_type_id: string; program_id: string | null; course_id: string | null }>(
      'SELECT annexure_type_id, program_id, course_id FROM milestone_config_sets WHERE id = $1',
      [setId],
      db,
    );
    if (!s || s.annexure_type_id !== annexureId || (s.course_id && s.course_id !== courseId) || (s.program_id && s.program_id !== c.program_id))
      throw AppError.validation([{ field: 'body.milestone_config_set_id', message: 'Choose a milestone configuration of this Annexure that applies to this course' }]);
  }
}

/*
 * The course is locked first: versions made at the same moment get their numbers one after the other. The lock does not hold up
 * batches being saved for the course.
 */
async function nextVersion(db: Db, courseId: string, annexureId: string): Promise<number> {
  await db.query('SELECT 1 FROM courses WHERE id = $1 FOR NO KEY UPDATE', [courseId]);
  return (await one<{ next: number }>(
    'SELECT coalesce(max(version), 0) + 1 AS next FROM course_financial_configs WHERE course_id = $1 AND annexure_type_id = $2',
    [courseId, annexureId],
    db,
  ))!.next;
}

const lockDraft = async (db: Db, id: string) => {
  const s = await one<{ status: string }>('SELECT status FROM course_financial_configs WHERE id = $1 FOR UPDATE', [id], db);
  if (!s) throw AppError.notFound('Financial configuration not found');
  if (s.status !== 'DRAFT') throw AppError.state('Only a draft can be changed. Create a new version instead.');
};

async function createIn(tx: Db, who: By, b: FinancialInput) {
  checkInput(b);
  await checkRefs(tx, b.course_id, b.annexure_type_id, b.milestone_config_set_id);
  const version = await nextVersion(tx, b.course_id, b.annexure_type_id);
  const r = (await one<{ id: string }>(
    `INSERT INTO course_financial_configs (course_id, annexure_type_id, version, fee_per_student, fee_includes_gst, pricing_method,
       billing_units, tax_treatment, gst_rate, milestone_config_set_id, bid_reference, effective_from, effective_to, notes, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15) RETURNING id`,
    [
      b.course_id, b.annexure_type_id, version, b.fee_per_student, b.fee_includes_gst, b.pricing_method, b.billing_units ?? null,
      b.tax_treatment, b.gst_rate, b.milestone_config_set_id ?? null, b.bid_reference ?? null, b.effective_from, b.effective_to ?? null,
      b.notes ?? null, who.id,
    ],
    tx,
  ))!;
  const f = await getFinancial(r.id, tx);
  await audit(tx, who, { action: 'financial_config.create', entity: 'financial_config', recordId: r.id, after: f });
  return f;
}

async function activateIn(tx: Db, who: By, id: string, supersede: boolean) {
  await lockDraft(tx, id);
  const f = await getFinancial(id, tx);
  /* Locked: two versions activated at the same moment are checked against each other, one after the other. */
  const course = await one<{ is_active: boolean }>('SELECT is_active FROM courses WHERE id = $1 FOR UPDATE', [f.course_id], tx);
  if (!course?.is_active) throw AppError.state('The course is switched off.');
  if (f.milestone_config_set_id) {
    const s = await one<{ status: string }>('SELECT status FROM milestone_config_sets WHERE id = $1', [f.milestone_config_set_id], tx);
    if (s?.status !== 'ACTIVE') throw AppError.state('The chosen milestone configuration is not active.');
  }
  const others = await rows<{ id: string; version: number; effective_from: string; effective_to: string | null }>(
    `SELECT id, version, effective_from, effective_to FROM course_financial_configs
     WHERE course_id = $1 AND annexure_type_id = $2 AND status = 'ACTIVE' AND id <> $3 FOR UPDATE`,
    [f.course_id, f.annexure_type_id, id],
    tx,
  );
  for (const o of others.filter((x) => overlaps({ from: x.effective_from, to: x.effective_to }, { from: f.effective_from, to: f.effective_to }))) {
    if (!supersede || o.effective_from >= f.effective_from)
      throw overlapError(o, f.effective_from);
    const closeOn = dayBefore(f.effective_from);
    await tx.query('UPDATE course_financial_configs SET effective_to = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [o.id, closeOn, who.id]);
    await audit(tx, who, {
      action: 'financial_config.superseded',
      entity: 'financial_config',
      recordId: o.id,
      before: { effective_to: o.effective_to },
      after: { effective_to: closeOn, superseded_by: id },
    });
  }
  await tx.query(
    "UPDATE course_financial_configs SET status = 'ACTIVE', activated_at = now(), activated_by = $2, updated_at = now(), updated_by = $2 WHERE id = $1",
    [id, who.id],
  );
  await audit(tx, who, { action: 'financial_config.activate', entity: 'financial_config', recordId: id, before: { status: 'DRAFT' }, after: { status: 'ACTIVE' } });
  return getFinancial(id, tx);
}

async function deactivateIn(tx: Db, who: By, id: string, reason: string) {
  const s = await one<{ status: string }>('SELECT status FROM course_financial_configs WHERE id = $1 FOR UPDATE', [id], tx);
  if (!s) throw AppError.notFound('Financial configuration not found');
  if (s.status !== 'ACTIVE') throw AppError.state('Only an active configuration can be deactivated.');
  await tx.query("UPDATE course_financial_configs SET status = 'INACTIVE', updated_at = now(), updated_by = $2 WHERE id = $1", [id, who.id]);
  await audit(tx, who, { action: 'financial_config.deactivate', entity: 'financial_config', recordId: id, reason, before: { status: 'ACTIVE' }, after: { status: 'INACTIVE' } });
  return getFinancial(id, tx);
}

export type FeeInput = Pick<FinancialInput, 'fee_per_student' | 'fee_includes_gst' | 'tax_treatment' | 'gst_rate' | 'bid_reference'>;

/*
 * Another fee of a course under an Annexure from a day on, in force at once: a new version, for the rest as the one in force on
 * that day, whose place it takes. One that starts later stays as it is.
 */
export async function replaceFee(tx: Db, who: By, of: { course_id: string; annexure_type_id: string; from: string }, fee: FeeInput, reason: string) {
  await tx.query('SELECT 1 FROM courses WHERE id = $1 FOR UPDATE', [of.course_id]);
  const active = await rows<FinancialRow>(
    `${SELECT} WHERE f.course_id = $1 AND f.annexure_type_id = $2 AND f.status = 'ACTIVE' AND coalesce(f.effective_to, 'infinity') >= $3::date ORDER BY f.effective_from`,
    [of.course_id, of.annexure_type_id, of.from],
    tx,
  );
  const now = active.find((f) => f.effective_from <= of.from);
  const later = active.find((f) => f.effective_from > of.from);
  if (now?.effective_from === of.from) await deactivateIn(tx, who, now.id, reason);
  const draft = await createIn(tx, who, {
    ...fee,
    course_id: of.course_id,
    annexure_type_id: of.annexure_type_id,
    pricing_method: (now?.pricing_method as FinancialInput['pricing_method'] | undefined) ?? 'PER_CANDIDATE',
    billing_units: now?.billing_units ?? null,
    milestone_config_set_id: now?.milestone_config_set_id ?? null,
    effective_from: of.from,
    effective_to: now ? now.effective_to : later ? dayBefore(later.effective_from) : null,
    notes: reason,
  });
  return activateIn(tx, who, draft.id, true);
}

export const financialConfigService = {
  async list(q: { course_id?: string; program_id?: string; annexure_type_id?: string; status?: string }) {
    const where: string[] = [];
    const params: unknown[] = [];
    for (const [col, v] of [['f.course_id', q.course_id], ['c.program_id', q.program_id], ['f.annexure_type_id', q.annexure_type_id], ['f.status', q.status]] as const)
      if (v) {
        params.push(v);
        where.push(`${col} = $${params.length}`);
      }
    const list = await rows<FinancialRow>(
      `${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY lower(p.name), lower(c.name), t.code, f.version DESC`,
      params,
    );
    return list.map(withBreakup);
  },

  get: (id: string) => getFinancial(id),

  create: (who: By, b: FinancialInput) => transaction((tx) => createIn(tx, who, b)),


  update(who: By, id: string, b: Omit<FinancialInput, 'course_id' | 'annexure_type_id'>) {
    checkInput(b);
    return transaction(async (tx) => {
      await lockDraft(tx, id);
      const before = await getFinancial(id, tx);
      await checkRefs(tx, before.course_id, before.annexure_type_id, b.milestone_config_set_id);
      await tx.query(
        `UPDATE course_financial_configs SET fee_per_student = $2, fee_includes_gst = $3, pricing_method = $4, billing_units = $5,
           tax_treatment = $6, gst_rate = $7, milestone_config_set_id = $8, bid_reference = $9, effective_from = $10, effective_to = $11,
           notes = $12, updated_at = now(), updated_by = $13
         WHERE id = $1`,
        [
          id, b.fee_per_student, b.fee_includes_gst, b.pricing_method, b.billing_units ?? null, b.tax_treatment, b.gst_rate,
          b.milestone_config_set_id ?? null, b.bid_reference === undefined ? before.bid_reference : b.bid_reference, b.effective_from,
          b.effective_to ?? null, b.notes === undefined ? before.notes : b.notes, who.id,
        ],
      );
      const after = await getFinancial(id, tx);
      const d = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
      await audit(tx, who, { action: 'financial_config.update', entity: 'financial_config', recordId: id, before: d.before, after: d.after });
      return after;
    });
  },

  activate: (who: By, id: string, supersede: boolean) => transaction((tx) => activateIn(tx, who, id, supersede)),


  deactivate: (who: By, id: string, reason: string) => transaction((tx) => deactivateIn(tx, who, id, reason)),


  newVersion(who: By, id: string) {
    return transaction(async (tx) => {
      const f = await getFinancial(id, tx);
      const version = await nextVersion(tx, f.course_id, f.annexure_type_id);
      const r = (await one<{ id: string }>(
        `INSERT INTO course_financial_configs (course_id, annexure_type_id, version, fee_per_student, fee_includes_gst, pricing_method,
           billing_units, tax_treatment, gst_rate, milestone_config_set_id, bid_reference, effective_from, effective_to, notes, created_by, updated_by)
         SELECT course_id, annexure_type_id, $2, fee_per_student, fee_includes_gst, pricing_method, billing_units, tax_treatment, gst_rate,
                milestone_config_set_id, bid_reference, effective_from, effective_to, notes, $3, $3
         FROM course_financial_configs WHERE id = $1 RETURNING id`,
        [id, version, who.id],
        tx,
      ))!;
      await audit(tx, who, { action: 'financial_config.new_version', entity: 'financial_config', recordId: r.id, after: { copied_from: id, version } });
      return getFinancial(r.id, tx);
    });
  },

  remove(who: By, id: string) {
    return transaction(async (tx) => {
      await lockDraft(tx, id);
      const f = await getFinancial(id, tx);
      await tx.query('DELETE FROM course_financial_configs WHERE id = $1', [id]);
      await audit(tx, who, { action: 'financial_config.delete_draft', entity: 'financial_config', recordId: id, before: f });
    });
  },
};
