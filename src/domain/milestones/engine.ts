import Decimal from 'decimal.js';
import { json, one, rows, type Db } from '../../db/database';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { audit, changes } from '../../lib/audit';
import { addDays, today } from '../../lib/dates';
import { displayDate } from '../../lib/format';
import { endFromSql } from '../../modules/batches/source-system';
import { receivedSql } from '../../modules/invoices/received';
import { getSettings, type Settings } from '../../modules/settings/settings';
import { workflowOf } from '../invoicing';
import type { AnnexureRules } from '../invoicing/rules';
import { STANDARD_RULES } from '../invoicing/standard';
import { expectedDate, onBatchEnd } from './dates';
import { commonBlockers, deriveStatus, type InvoiceSummary } from './status';
import type { MilestoneTerms, PlacementState } from './types';

/*
 * The milestone engine (PRD §21 step 4, §19):
 * - initialize: when a batch is approved, take its financial terms (the active course financial configuration and milestone
 *   set effective on the batch start date) into a snapshot, and create the batch's milestones from it;
 * - refresh: recompute each milestone's expected date, default invoice quantity, blockers and status. Run after every event
 *   that can change them and by the scheduled job (dates move into Upcoming / Due / Overdue by themselves). Idempotent.
 * - revise: a controlled change of an existing batch's terms, as a new snapshot revision with a reason (§7.2).
 */
interface BatchRow {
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
  /* The row of the Annexure table it follows; null: the terms of the whole Annexure. */
  annexure_row_id: string | null;
  /* Entered when the batch was configured, when it is not the fee of its course. */
  configured_fee?: OwnFee | null;
}

export interface Terms {
  /* `rules` is missing in snapshots taken before the Annexure rules could be configured: the service's defaults apply. */
  annexure: { id: string; code: string; name: string; workflow: string; rules?: AnnexureRules };
  program: { id: string; name: string };
  course: { id: string; name: string; code: string | null; category: string | null; duration_value: number | null; duration_unit: string | null };
  financial: {
    /* null: the fee of this batch alone (own_fee), which is no fee of its course. */
    config_id: string | null;
    version: number | null;
    own_fee?: true;
    fee_per_student: string;
    fee_includes_gst: boolean;
    pricing_method: string;
    billing_units: string | null;
    tax_treatment: string;
    gst_rate: string;
    bid_reference: string | null;
    effective_from: string;
    effective_to: string | null;
    /* Only with own_fee, when the payment terms were chosen for this batch: a set, or null = those that usually apply. */
    milestone_config_set_id?: string | null;
  };
  /* The row of the Annexure table it follows (Q-80). Missing: none. */
  annexure_row?: { id: string; sr_no: string; programme: string; duration: string | null };
  milestone_set: { id: string; name: string; version: number; effective_from: string; effective_to: string | null };
  milestones: MilestoneTerms[];
}

/* A fee of one batch alone. Without a pricing method it is charged as the course's fee under the Annexure is, else per candidate. */
export type OwnFee = Pick<Terms['financial'], 'fee_per_student' | 'fee_includes_gst' | 'tax_treatment' | 'gst_rate' | 'bid_reference'> &
  Partial<Pick<Terms['financial'], 'pricing_method' | 'billing_units' | 'milestone_config_set_id'>>;

export type TermsProblem = 'NOT_APPROVED' | 'NO_FINANCIAL_CONFIG' | 'NO_MILESTONE_CONFIG' | 'PINNED_SET_NOT_ACTIVE';

export const PROBLEM_TEXT: Record<TermsProblem, string> = {
  NOT_APPROVED: 'The batch is not approved',
  NO_FINANCIAL_CONFIG: 'No active financial configuration for this course and Annexure on the batch start date',
  NO_MILESTONE_CONFIG: 'No active milestone configuration for this Annexure on the batch start date',
  PINNED_SET_NOT_ACTIVE: 'The milestone configuration chosen in the financial configuration is not active on the batch start date',
};

const ITEM_COLUMNS = `sequence, code, name, description, percentage, eligibility_type, eligibility_condition, date_method,
  date_value, fixed_date, required_verifications, required_documents, requires_approval, placement_threshold,
  not_payable_after_days, payment_terms_days`;

/* The terms of a batch field by field, for the audit log: what was changed can be read there without comparing two whole sets. */
const termFields = ({ annexure, annexure_row: row, financial: f, milestone_set, milestones }: Terms) => ({
  annexure: annexure.name,
  annexure_row: row ? `Sr. No. ${row.sr_no}, ${row.programme}` : null,
  fee_per_student: f.fee_per_student,
  fee_for_this_batch_only: Boolean(f.own_fee),
  pricing_method: f.pricing_method,
  billing_units: f.billing_units,
  fee_includes_gst: f.fee_includes_gst,
  tax_treatment: f.tax_treatment,
  gst_rate: f.gst_rate,
  bid_reference: f.bid_reference,
  course_fee_version: f.version,
  payment_terms: `${milestone_set.name}, version ${milestone_set.version}`,
  invoices: milestones.map((m) => `${m.code} ${m.name} ${m.percentage}%`),
});

const lockBatch = (db: Db, id: string) =>
  one<BatchRow>(
    `SELECT id, status, program_id, course_id, name, batch_quantity, approved_quantity, start_date, end_date, annexure_type_id, annexure_row_id, configured_fee
     FROM batches WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [id],
    db,
  );

/*
 * The terms a batch would get now: the configurations in force on its start date; with `own`, that fee instead of its course's; with
 * `keep`, the Annexure, row and payment terms it has, whatever became of them since (only the fee is looked up).
 */
export async function resolveTerms(db: Db, b: BatchRow, own?: OwnFee | null, keep?: Terms | null): Promise<{ terms: Terms } | { problem: TermsProblem }> {
  if (b.status !== 'APPROVED' || !b.course_id || !b.program_id || !b.annexure_type_id || !b.start_date) return { problem: 'NOT_APPROVED' };
  const ofCourse = await one<Terms['financial'] & { milestone_config_set_id: string | null }>(
    `SELECT id AS config_id, version, fee_per_student, fee_includes_gst, pricing_method, billing_units, tax_treatment, gst_rate,
            bid_reference, effective_from, effective_to, milestone_config_set_id
     FROM course_financial_configs
     WHERE course_id = $1 AND annexure_type_id = $2 AND status = 'ACTIVE'
       AND effective_from <= $3::date AND (effective_to IS NULL OR effective_to >= $3::date)
     ORDER BY effective_from DESC LIMIT 1`,
    [b.course_id, b.annexure_type_id, b.start_date],
    db,
  );
  const fin = own
    ? {
        config_id: null,
        version: null,
        own_fee: true as const,
        fee_per_student: new Decimal(own.fee_per_student).toFixed(2),
        fee_includes_gst: own.fee_includes_gst,
        pricing_method: own.pricing_method ?? ofCourse?.pricing_method ?? 'PER_CANDIDATE',
        billing_units: own.pricing_method ? (own.billing_units ? new Decimal(own.billing_units).toFixed(2) : null) : (ofCourse?.billing_units ?? null),
        tax_treatment: own.tax_treatment,
        gst_rate: new Decimal(own.gst_rate).toFixed(2),
        bid_reference: own.bid_reference,
        effective_from: b.start_date,
        effective_to: null,
        milestone_config_set_id: own.milestone_config_set_id !== undefined ? own.milestone_config_set_id : (ofCourse?.milestone_config_set_id ?? null),
      }
    : ofCourse;
  if (!fin) return { problem: 'NO_FINANCIAL_CONFIG' };
  const effective = `status = 'ACTIVE' AND effective_from <= $2::date AND (effective_to IS NULL OR effective_to >= $2::date)`;
  const program = (await one<Terms['program']>('SELECT id, name FROM programs WHERE id = $1', [b.program_id], db))!;
  const course = (await one<Terms['course']>(
    'SELECT id, name, code, category, duration_value, duration_unit FROM courses WHERE id = $1',
    [b.course_id],
    db,
  ))!;
  const { milestone_config_set_id: pinned, ...rest } = fin;
  const financial = own && own.milestone_config_set_id !== undefined ? { ...rest, milestone_config_set_id: pinned } : rest;
  if (keep)
    return { terms: { annexure: keep.annexure, ...(keep.annexure_row ? { annexure_row: keep.annexure_row } : {}), program, course, financial, milestone_set: keep.milestone_set, milestones: keep.milestones } };
  /* The terms of the row it follows come before all others; a row without its own has those of the Annexure. */
  const row = b.annexure_row_id
    ? await one<NonNullable<Terms['annexure_row']>>('SELECT id, sr_no, programme, duration FROM annexure_rows WHERE id = $1 AND annexure_type_id = $2', [b.annexure_row_id, b.annexure_type_id], db)
    : null;
  const ofRow = row
    ? await one<Terms['milestone_set']>("SELECT id, name, version, effective_from, effective_to FROM milestone_config_sets WHERE annexure_row_id = $1 AND status = 'ACTIVE'", [row.id], db)
    : null;
  const set = ofRow ?? (fin.milestone_config_set_id
    ? await one<Terms['milestone_set']>(
        `SELECT id, name, version, effective_from, effective_to FROM milestone_config_sets WHERE id = $1 AND annexure_type_id = $3 AND ${effective}`,
        [fin.milestone_config_set_id, b.start_date, b.annexure_type_id],
        db,
      )
    : /* The most specific active set: of the course, else of the program, else of the whole Annexure. */
      await one<Terms['milestone_set']>(
        `SELECT id, name, version, effective_from, effective_to FROM milestone_config_sets
         WHERE annexure_type_id = $1 AND annexure_row_id IS NULL AND ${effective}
           AND (course_id = $3 OR (course_id IS NULL AND program_id = $4) OR (course_id IS NULL AND program_id IS NULL))
         ORDER BY (course_id IS NOT NULL) DESC, (program_id IS NOT NULL) DESC, effective_from DESC LIMIT 1`,
        [b.annexure_type_id, b.start_date, b.course_id, b.program_id],
        db,
      ));
  if (!set) return { problem: fin.milestone_config_set_id ? 'PINNED_SET_NOT_ACTIVE' : 'NO_MILESTONE_CONFIG' };
  const milestones = await rows<MilestoneTerms>(
    `SELECT ${ITEM_COLUMNS} FROM milestone_config_items WHERE set_id = $1 ORDER BY sequence`,
    [set.id],
    db,
  );
  const annexure = (await one<Terms['annexure']>('SELECT id, code, name, workflow, rules FROM annexure_types WHERE id = $1', [b.annexure_type_id], db))!;
  /* The terms of a row may have every condition: its milestones go by that, in the service of their Annexure. */
  if (ofRow) annexure.rules = STANDARD_RULES;
  return { terms: { annexure, ...(row ? { annexure_row: row } : {}), program, course, financial, milestone_set: set, milestones } };
}

/* Q-1: the approved candidates once there are any, else the batch quantity. */
const defaultQuantity = (b: BatchRow): number =>
  b.approved_quantity && b.approved_quantity > 0
    ? b.approved_quantity
    : (b.batch_quantity ?? 0);

async function insertMilestones(db: Db, b: BatchRow, snapshotId: string, items: MilestoneTerms[], qty: number, only?: Set<number>) {
  for (const m of items) {
    if (only && !only.has(m.sequence)) continue;
    await db.query(
      `INSERT INTO batch_milestones (batch_id, snapshot_id, ${ITEM_COLUMNS}, expected_date, invoice_quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14::jsonb, $15, $16, $17, $18, $19, $20)`,
      [
        b.id, snapshotId, m.sequence, m.code, m.name, m.description, m.percentage, m.eligibility_type, m.eligibility_condition,
        m.date_method, m.date_value, m.fixed_date, json(m.required_verifications), json(m.required_documents), m.requires_approval,
        m.placement_threshold, m.not_payable_after_days, m.payment_terms_days, expectedDate(m, b), qty,
      ],
    );
  }
}

/*
 * Starts the financial workflow of an approved batch (idempotent: a batch that has a snapshot is left as it is). Returns the
 * reason when the configurations it needs are missing; the scheduled job tries again later.
 */
export async function initializeFinancialWorkflow(
  db: Db,
  batchId: string,
  who: By | null,
): Promise<{ initialized: boolean; problem?: TermsProblem }> {
  const b = await lockBatch(db, batchId);
  if (!b) return { initialized: false, problem: 'NOT_APPROVED' };
  const existing = await one('SELECT 1 FROM batch_financial_snapshots WHERE batch_id = $1', [batchId], db);
  if (existing) return { initialized: false };
  const r = await resolveTerms(db, b, b.configured_fee);
  if ('problem' in r) return { initialized: false, problem: r.problem };
  const snap = (await one<{ id: string }>(
    `INSERT INTO batch_financial_snapshots (batch_id, revision, annexure_type_id, financial_config_id, milestone_config_set_id, terms, created_by)
     VALUES ($1, 1, $2, $3, $4, $5::jsonb, $6) RETURNING id`,
    [b.id, r.terms.annexure.id, r.terms.financial.config_id, r.terms.milestone_set.id, json(r.terms), who?.id ?? null],
    db,
  ))!;
  await insertMilestones(db, b, snap.id, r.terms.milestones, defaultQuantity(b));
  await audit(db, who, {
    action: 'batch.financial_snapshot',
    entity: 'batch',
    recordId: b.id,
    after: { snapshot_id: snap.id, revision: 1, ...termFields(r.terms) },
  });
  await refreshBatch(db, b.id);
  return { initialized: true };
}

/* The active (issued) invoice of each milestone of a batch: its total, what has been received and its due date. */
async function invoiceSummaries(db: Db, batchId: string): Promise<Map<string, InvoiceSummary & { invoice_date: string }>> {
  const list = await rows<InvoiceSummary & { invoice_date: string; milestone_id: string }>(
    `SELECT i.milestone_id, i.total_amount::text AS total, (${receivedSql('i')})::numeric(14,2)::text AS received, i.due_date, i.invoice_date
     FROM invoices i WHERE i.batch_id = $1 AND i.status = 'ISSUED'`,
    [batchId],
    db,
  );
  return new Map(list.map(({ milestone_id, ...s }) => [milestone_id, s]));
}

/*
 * A controlled revision of an approved batch's terms (PRD §7.2): a new snapshot from the configurations in force now, with a
 * reason. Milestones without an invoice take the new terms; a milestone with an invoice keeps its own. Another Annexure (set on
 * the batch before this) is only possible while no invoice is issued (OPEN_QUESTIONS Q-58).
 *
 * The fee: `fee` = one of this batch alone; 'COURSE' = that of its course. Without it, a batch with a fee of its own keeps it under
 * the same Annexure; every other takes that of its course. `cancelled`: the numbers of the invoices cancelled for it, for the log.
 */
export async function reviseTerms(db: Db, batchId: string, who: By, reason: string, fee?: OwnFee | 'COURSE', cancelled: string[] = [], newest = false): Promise<{ revision: number } | { problem: TermsProblem }> {
  const b = await lockBatch(db, batchId);
  if (!b) return { problem: 'NOT_APPROVED' };
  const last = await one<{ id: string; revision: number; annexure_type_id: string; terms: Terms }>(
    'SELECT id, revision, annexure_type_id, terms FROM batch_financial_snapshots WHERE batch_id = $1 ORDER BY revision DESC LIMIT 1',
    [batchId],
    db,
  );
  if (!last) return { problem: 'NOT_APPROVED' };
  const invoiced = await invoiceSummaries(db, batchId);
  const current = await rows<{ id: string; sequence: number; code: string; percentage: string; snapshot_id: string; kept: boolean }>(
    `SELECT m.id, m.sequence, m.code, m.percentage::text, m.snapshot_id,
            EXISTS (SELECT 1 FROM invoices i WHERE i.milestone_id = m.id) OR EXISTS (SELECT 1 FROM milestone_quantity_changes q WHERE q.milestone_id = m.id) AS kept
     FROM batch_milestones m WHERE m.batch_id = $1 ORDER BY m.sequence`,
    [batchId],
    db,
  );
  const otherAnnexure = last.annexure_type_id !== b.annexure_type_id;
  if (otherAnnexure && invoiced.size) {
    const codes = current.filter((m) => invoiced.has(m.id)).map((m) => m.code).join(', ');
    throw AppError.state(`${codes} of this batch ${invoiced.size > 1 ? 'are' : 'is'} already invoiced by ${last.terms.annexure.name}. The Annexure can change only after ${invoiced.size > 1 ? 'those invoices are' : 'that invoice is'} cancelled.`);
  }
  const was = last.terms.financial;
  const kept = was.own_fee && !otherAnnexure ? was : null;
  /* Another amount under the same Annexure is charged as the batch's own fee was (per student, month or day), unless it says how. */
  const own = fee === 'COURSE' ? null : fee ? { ...fee, ...(kept && kept.milestone_config_set_id !== undefined ? { milestone_config_set_id: kept.milestone_config_set_id } : {}), ...(kept && !fee.pricing_method ? { pricing_method: kept.pricing_method, billing_units: kept.billing_units } : {}) } : kept;
  /* It keeps the payment terms it has, unless it moves to another Annexure or row, or the newest are asked for (Q-58). */
  const sameRow = (last.terms.annexure_row?.id ?? null) === b.annexure_row_id;
  const r = await resolveTerms(db, b, own, !newest && !otherAnnexure && sameRow ? last.terms : null);
  if ('problem' in r) return r;
  const wanted = new Set(r.terms.milestones.map((m) => m.sequence));
  const done = new Map(current.filter((m) => invoiced.has(m.id)).map((m) => [m.sequence, m]));
  if ([...wanted].every((s) => done.has(s))) throw AppError.state('Every invoice of this batch has been issued: nothing is left to change.');
  const same = await one<{ same: boolean }>('SELECT terms = $2::jsonb AS same FROM batch_financial_snapshots WHERE id = $1', [last.id, json(r.terms)], db);
  if (same?.same && current.every((m) => invoiced.has(m.id) || !wanted.has(m.sequence) || m.snapshot_id === last.id))
    throw AppError.state('Nothing to change: the batch already has this configuration.');
  /* What is invoiced keeps its share, so the others must still make the whole of it. */
  const total = [...[...done.values()].map((m) => m.percentage), ...r.terms.milestones.filter((m) => !done.has(m.sequence)).map((m) => m.percentage)].reduce((s, p) => s.plus(p), new Decimal(0));
  if (!total.equals(100))
    throw AppError.state(`With the invoices already issued the shares would add up to ${total.toFixed(2)}%, not 100%. Cancel those invoices first, or set payment terms that fit them.`);
  const revision = last.revision + 1;
  const snap = (await one<{ id: string }>(
    `INSERT INTO batch_financial_snapshots (batch_id, revision, annexure_type_id, financial_config_id, milestone_config_set_id, terms, reason, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING id`,
    [b.id, revision, r.terms.annexure.id, r.terms.financial.config_id, r.terms.milestone_set.id, json(r.terms), reason, who.id],
    db,
  ))!;
  for (const m of current) {
    if (wanted.has(m.sequence) || invoiced.has(m.id)) continue;
    /* One with a history (a cancelled invoice, a changed count) stays for it, and is never a receivable again. */
    if (m.kept)
      await db.query(
        'UPDATE batch_milestones SET not_eligible = true, not_eligible_reason = $2, not_eligible_at = now(), not_eligible_by = $3, updated_at = now(), updated_by = $3 WHERE id = $1',
        [m.id, `Not part of the terms of this batch since revision ${revision}`, who.id],
      );
    else await db.query('DELETE FROM batch_milestones WHERE id = $1', [m.id]);
  }
  /* A Not Eligible mark was about the milestone of then: it goes when another one takes its place. */
  const before = new Set(otherAnnexure ? [] : last.terms.milestones.map((m) => m.sequence));
  for (const t of r.terms.milestones) {
    const row = current.find((c) => c.sequence === t.sequence);
    if (row && invoiced.has(row.id)) continue;
    if (row)
      await db.query(
        `UPDATE batch_milestones SET snapshot_id = $2, code = $3, name = $4, description = $5, percentage = $6, eligibility_type = $7,
           eligibility_condition = $8, date_method = $9, date_value = $10, fixed_date = $11, required_verifications = $12::jsonb,
           required_documents = $13::jsonb, requires_approval = $14, placement_threshold = $15, not_payable_after_days = $16,
           payment_terms_days = $17, updated_at = now(), updated_by = $18${
             before.has(t.sequence) ? '' : ', not_eligible = false, not_eligible_reason = NULL, not_eligible_at = NULL, not_eligible_by = NULL'
           }
         WHERE id = $1`,
        [
          row.id, snap.id, t.code, t.name, t.description, t.percentage, t.eligibility_type, t.eligibility_condition, t.date_method,
          t.date_value, t.fixed_date, json(t.required_verifications), json(t.required_documents), t.requires_approval,
          t.placement_threshold, t.not_payable_after_days, t.payment_terms_days, who.id,
        ],
      );
  }
  const have = new Set(current.map((c) => c.sequence));
  await insertMilestones(db, b, snap.id, r.terms.milestones, defaultQuantity(b), new Set([...wanted].filter((s) => !have.has(s))));
  const d = changes(termFields(last.terms), termFields(r.terms));
  await audit(db, who, {
    action: 'batch.terms_revision',
    entity: 'batch',
    recordId: b.id,
    reason,
    before: { revision: last.revision, ...d.before },
    after: { snapshot_id: snap.id, revision, ...d.after, ...(cancelled.length ? { cancelled_invoices: cancelled } : {}) },
  });
  await refreshBatch(db, b.id);
  return { revision };
}

interface MilestoneRow extends MilestoneTerms {
  id: string;
  snapshot_id: string;
  expected_date: string | null;
  invoice_quantity: number;
  invoice_quantity_source: 'DEFAULT' | 'MANUAL';
  status: string;
  can_generate: boolean;
  blockers: string[];
  not_eligible: boolean;
}

/* What the next milestone needs to know of the one before it. */
interface Before {
  code: string;
  date: string | null;
  waiting: boolean;
  onEnd: boolean;
}

/* The live placement verification of a batch, with the kinds of its documents and the placement %. */
export const placementState = (db: Db, batchId: string) =>
  one<PlacementState>(
    `SELECT v.status,
            coalesce((SELECT json_agg(DISTINCT d.kind) FROM documents d
                      WHERE d.owner_type = 'VERIFICATION' AND d.owner_id = v.id AND d.deleted_at IS NULL), '[]') AS documents,
            p.placement_percentage
     FROM milestone_verifications v LEFT JOIN placement_verifications p ON p.verification_id = v.id
     WHERE v.batch_id = $1 AND v.kind = 'PLACEMENT' AND v.status IN ('SUBMITTED', 'APPROVED')`,
    [batchId],
    db,
  );

/*
 * Recomputes every milestone of a batch; writes only what changed. Returns the number of milestones changed. Locks the batch
 * (domain/locks.ts), so it never writes a status worked out from values that another request is changing.
 */
export async function refreshBatch(db: Db, batchId: string, when: string = today()): Promise<number> {
  const b = await one<BatchRow & { external_ended_at: Date | null; end_from: string | null }>(
    `SELECT id, status, program_id, course_id, name, batch_quantity, approved_quantity, start_date, end_date, annexure_type_id, annexure_row_id,
            external_ended_at, ${endFromSql('batches')} AS end_from
     FROM batches WHERE id = $1 FOR UPDATE`,
    [batchId],
    db,
  );
  if (!b) return 0;
  /* Each milestone goes by the Annexure rules of its own snapshot: one that was invoiced keeps its terms when they are revised. */
  const snapshots = await rows<{ id: string; annexure: Terms['annexure'] }>("SELECT id, terms->'annexure' AS annexure FROM batch_financial_snapshots WHERE batch_id = $1", [batchId], db);
  if (!snapshots.length) return 0;
  const workflows = new Map(snapshots.map((s) => [s.id, workflowOf(s.annexure)]));
  const settings = await getSettings(db);
  const placement = await placementState(db, batchId);
  const invoices = await invoiceSummaries(db, batchId);
  const milestones = await rows<MilestoneRow>(
    `SELECT id, snapshot_id, ${ITEM_COLUMNS}, expected_date, invoice_quantity, invoice_quantity_source, status, can_generate, blockers, not_eligible
     FROM batch_milestones WHERE batch_id = $1 ORDER BY sequence`,
    [batchId],
    db,
  );
  const ctx = { today: when, batch: { status: b.status, start_date: b.start_date, end_date: b.end_date }, placement };
  /* The system that has not said yet that the batch has ended (OPEN_QUESTIONS Q-54). */
  const runsIn = b.external_ended_at ? null : b.end_from;
  let changed = 0;
  /* The milestone before, for a schedule that counts from invoice to invoice. */
  let previous = null as Before | null;
  for (const m of milestones) {
    const invoice = invoices.get(m.id) ?? null;
    const before: Before | null = previous;
    const expected: string | null = invoice ? m.expected_date : expectedDate(m, b, before?.date);
    const quantity = !invoice && m.invoice_quantity_source === 'DEFAULT' ? defaultQuantity(b) || m.invoice_quantity : m.invoice_quantity;
    /* Its days count from that invoice, so it cannot come first. A milestone that is not payable holds nothing up. */
    const waitsFor = m.date_method === 'DAYS_AFTER_PREVIOUS' && before?.waiting ? before.code : null;
    /* A milestone the Annexure puts on the end of the batch is not invoiced on a planned end date. */
    const onEnd = onBatchEnd(m, before?.onEnd);
    const waitsForEnd = !invoice && onEnd ? runsIn : null;
    const blockers = [
      ...(waitsForEnd ? [`The batch has not ended in ${waitsForEnd} yet`] : []),
      ...(waitsFor ? [`Waits for the invoice of ${waitsFor}`] : []),
      ...commonBlockers({ batchStatus: b.status, expectedDate: expected, today: when, invoiceQuantity: quantity }),
      ...workflows.get(m.snapshot_id)!.conditionBlockers(m, ctx),
    ];
    let notEligible = m.not_eligible;
    /* The stipulated period of the placement condition has passed (OPEN_QUESTIONS Q-21): not payable, never a receivable. It has
       not begun while the milestone still waits for our own invoice before it, or for the end of the batch. */
    if (
      !invoice && !notEligible && !waitsFor && !waitsForEnd && m.eligibility_type === 'PLACEMENT' && m.not_payable_after_days && expected &&
      when > addDays(expected, m.not_payable_after_days) && blockers.length > 0
    ) {
      notEligible = true;
      const reasonText = `Placement condition not met within ${m.not_payable_after_days} days after ${displayDate(expected)}`;
      await db.query(
        `UPDATE batch_milestones SET not_eligible = true, not_eligible_reason = $2, not_eligible_at = now(), not_eligible_by = NULL WHERE id = $1`,
        [m.id, reasonText],
      );
      await audit(db, null, { action: 'milestone.not_eligible', entity: 'batch_milestone', recordId: m.id, reason: reasonText });
    }
    previous = { code: m.code, date: invoice ? invoice.invoice_date : expected, waiting: !invoice && !notEligible, onEnd: onEnd && !invoice };
    const s = deriveStatus({
      today: when,
      upcomingWindowDays: settings.upcoming_window_days,
      batchStatus: b.status,
      expectedDate: expected,
      notEligible,
      invoice,
      blockers,
    });
    const same =
      m.expected_date === expected &&
      m.invoice_quantity === quantity &&
      m.status === s.status &&
      m.can_generate === s.canGenerate &&
      JSON.stringify(m.blockers) === JSON.stringify(s.blockers);
    if (same) continue;
    changed += 1;
    await db.query(
      `UPDATE batch_milestones SET expected_date = $2, invoice_quantity = $3, status = $4, can_generate = $5, blockers = $6::jsonb,
         status_refreshed_at = now(), updated_at = now()
       WHERE id = $1`,
      [m.id, expected, quantity, s.status, s.canGenerate, json(s.blockers)],
    );
  }
  return changed;
}
