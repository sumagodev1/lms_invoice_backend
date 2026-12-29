import { randomUUID } from 'node:crypto';
import { database, json, one, rows, transaction, type Db } from '../../db/database';
import { buildInvoiceContent, type InvoiceBatch, type InvoiceContent, type PoReference } from '../../domain/invoice';
import { workflowOf } from '../../domain/invoicing';
import { taxBreakup } from '../../domain/invoicing/calculation';
import { needsPlacement } from '../../domain/invoicing/workflow';
import { refreshBatch, type Terms } from '../../domain/milestones/engine';
import type { MilestoneTerms } from '../../domain/milestones/types';
import { lockBatchOf } from '../../domain/locks';
import { INVOICE_NUMBER_MAX, nextNumber, peekNumber } from '../../domain/numbering';
import type { By } from '../../http/api';
import { AppError, ERROR_CODES } from '../../http/errors';
import { violated } from '../../http/middleware';
import { pageMeta } from '../../http/respond';
import { audit, CHANGES_ONLY } from '../../lib/audit';
import { addDays, daysBetween, today } from '../../lib/dates';
import { displayDate, inr } from '../../lib/format';
import { dec } from '../../lib/money';
import { readBytes, readFile, removeFile, saveFile } from '../../lib/storage';
import { PDF_MIME } from '../../pdf/kit';
import { renderTaxInvoice } from '../../pdf/tax-invoice';
import { DOCX_MIME, renderTaxInvoiceDocx } from '../../word/tax-invoice';
import { endFromSql, studentsFromSql } from '../batches/source-system';
import { suggestedBatchOrder } from '../batches/engagement';
import { invoiceBuyer, invoiceSeller } from '../billing/billing.service';
import { paymentsOf } from '../payments/payments.query';
import { logoOf } from '../po/po-templates.service';
import { getSettings } from '../settings/settings';
import { receivedSql } from './received';

/*
 * Annexure-wise invoicing (PRD §7–§10, §17).
 *
 * Generate: an authorised user asks for the invoice of one batch milestone. The server re-checks everything first (§8.5, BR-11):
 * the milestone's status is recomputed and it must be Due with nothing blocking it, and without an active invoice. The batch's
 * own Annexure service (chosen by the Annexure type, §7.1) makes the line from the milestone's own percentage and quantity and
 * the batch's snapshot terms; GST follows the seller's and the client's states. The invoice gets the next number (§16), its PDF
 * is made and stored with every value printed, and the milestone becomes Generated.
 *
 * Quantity: each milestone has its own invoice quantity (BR-17), changed only by authorised users with a reason, recorded with
 * the amounts before and after (§9.4); above the approved limit only with the explicit permission (§9.5.8). An issued invoice is
 * never changed: it is cancelled with a reason and a replacement issued (OPEN_QUESTIONS Q-3, Q-4).
 */
type MilestoneRow = MilestoneTerms & {
  id: string;
  batch_id: string;
  snapshot_id: string;
  expected_date: string | null;
  invoice_quantity: number;
  invoice_quantity_source: string;
  status: string;
  can_generate: boolean;
  blockers: string[];
  not_eligible_reason: string | null;
};

const MILESTONE = `SELECT m.id, m.batch_id, m.snapshot_id, m.sequence, m.code, m.name, m.description, m.percentage::text, m.eligibility_type,
    m.eligibility_condition, m.date_method, m.date_value::text, m.fixed_date, m.required_verifications, m.required_documents,
    m.requires_approval, m.placement_threshold::text, m.not_payable_after_days, m.payment_terms_days, m.expected_date,
    m.invoice_quantity, m.invoice_quantity_source, m.status, m.can_generate, m.blockers, m.not_eligible_reason
  FROM batch_milestones m`;

type BatchRow = InvoiceBatch & { external_code: string | null; status: string; client_id: string | null; annexure_type_id: string; students_from: string | null };


/* The batch first, then the milestone (domain/locks.ts). */
const lockMilestone = async (db: Db, id: string) => {
  await lockBatchOf(db, 'batch_milestones', id);
  const m = await one<MilestoneRow>(`${MILESTONE} WHERE m.id = $1 FOR UPDATE`, [id], db);
  if (!m) throw AppError.notFound('Milestone not found');
  return m;
};

const batchOf = (db: Db, id: string) =>
  one<BatchRow>(
    `SELECT id, name, external_code, (SELECT ce.name FROM centres ce WHERE ce.id = batches.centre_id) AS centre_name, status, batch_quantity, approved_quantity, start_date, end_date, client_po_number, client_po_line_item, client_po_date, engagement_order, client_id,
            annexure_type_id, ${studentsFromSql('batches')} AS students_from
     FROM batches WHERE id = $1`,
    [id],
    db,
  ).then((b) => b!);

const snapshotOf = (db: Db, id: string) =>
  one<{ terms: Terms; revision: number }>('SELECT terms, revision FROM batch_financial_snapshots WHERE id = $1', [id], db).then((s) => s!);

/*
 * The references the tax invoice prints (OPEN_QUESTIONS Q-66): the Engagement Order (the batch's own, else its client's) and the
 * Batch-wise Order with its date (the client's order entered on the batch, else the PO issued here). None of
 * them may be empty when an invoice is issued: Generate invoice asks for them.
 */
export async function invoiceReferences(db: Db, b: BatchRow) {
  const client = await one<{ id: string; name: string; engagement_order: string | null }>(
    'SELECT id, name, engagement_order FROM clients WHERE is_active AND (id = $1 OR ($1::uuid IS NULL AND is_default)) ORDER BY is_default LIMIT 1',
    [b.client_id],
    db,
  );
  const po = await one<{ number: string; date: string }>("SELECT po_number AS number, po_date AS date FROM purchase_orders WHERE batch_id = $1 AND status = 'ISSUED'", [b.id], db);
  return {
    /* The client billed; client_id only when the batch names it itself (else it is the default client). */
    client_id: b.client_id,
    client: client && { id: client.id, name: client.name },
    engagement_order: b.engagement_order,
    client_engagement_order: client?.engagement_order ?? null,
    client_po_number: b.client_po_number,
    client_po_date: b.client_po_date ?? null,
    purchase_order: po,
    /* Filled in where the batch has neither, to keep or change. */
    suggested_batch_order: b.client_po_number || po ? null : await suggestedBatchOrder(db),
  };
}

/* What the invoice would print empty among its references. */
function referencesMissing(engagement: string | null | undefined, po: PoReference | null) {
  const missing: { field: string; message: string }[] = [];
  if (!engagement?.trim()) missing.push({ field: 'body.engagement_order', message: 'Enter the Engagement Order: it is printed on the invoice' });
  if (!po?.number?.trim()) missing.push({ field: 'body.client_po_number', message: 'Enter the Batch-wise Order number: it is printed on the invoice' });
  if (!po?.date) missing.push({ field: 'body.client_po_date', message: 'Enter the date of the Batch-wise Order: it is printed on the invoice' });
  return missing;
}

/* What may be changed in Generate invoice, just before the invoice is issued (OPEN_QUESTIONS Q-66). */
export interface InvoiceChanges {
  quantity?: number;
  /* The client billed: it brings the Engagement Order, and its state decides the GST (OPEN_QUESTIONS Q-72). */
  client_id?: string;
  client_po_number?: string | null;
  client_po_date?: string | null;
  engagement_order?: string | null;
  reason?: string;
  /* Typed before it is issued; without them the next number and today (OPEN_QUESTIONS Q-77). */
  invoice_number?: string;
  invoice_date?: string;
}
type NumberAndDate = Pick<InvoiceChanges, 'invoice_number' | 'invoice_date'>;
/* Whether an invoice, also a cancelled one, has this number; in capitals or not it is the same number. */
const numberTaken = (db: Db) => async (n: string) => !!(await one('SELECT 1 FROM invoices WHERE lower(invoice_number) = lower($1)', [n], db));
/* Q-77: not before the day the milestone was reached (it was not payable before), and not in the future. */
function checkInvoiceDate(date: string, m: Pick<MilestoneRow, 'expected_date'>) {
  const wrong = (message: string) => AppError.validation([{ field: 'body.invoice_date', message }]);
  if (daysBetween(today(), date) > 0) throw wrong('The invoice date cannot be after today');
  if (m.expected_date && daysBetween(m.expected_date, date) < 0) throw wrong(`The invoice date cannot be before ${displayDate(m.expected_date)}, the day this milestone was reached`);
}
const REFERENCES = ['client_id', 'client_po_number', 'client_po_date', 'engagement_order'] as const;
const REFERENCE_NAME = { client_id: 'the client', client_po_number: 'the Batch-wise Order number', client_po_date: 'the date of the Batch-wise Order', engagement_order: 'the Engagement Order' } as const;

/* The quantity a milestone may be invoiced on without the permission to exceed it (PRD §9.5.8). */
const quantityLimit = (b: Pick<BatchRow, 'batch_quantity' | 'approved_quantity'>) =>
  b.approved_quantity && b.approved_quantity > 0 ? b.approved_quantity : b.batch_quantity;

/*
 * What the milestone would be invoiced at, on a quantity: by the batch's Annexure service and the parties as configured now
 * (when the seller or client is not set up yet, as within one state).
 */
async function amountsAt(db: Db, m: MilestoneRow, b: Pick<BatchRow, 'client_id'>, terms: Terms, quantity: number) {
  const seller = await one<{ state_code: string }>('SELECT state_code FROM company_profiles WHERE is_default AND is_active', [], db);
  const buyer = b.client_id
    ? await one<{ state_code: string }>('SELECT state_code FROM clients WHERE id = $1', [b.client_id], db)
    : await one<{ state_code: string }>('SELECT state_code FROM clients WHERE is_default AND is_active', [], db);
  return { ...amountsFor(m, terms, quantity, seller?.state_code, buyer?.state_code), parties_configured: !!(seller && buyer) };
}
function amountsFor(m: MilestoneTerms, terms: Terms, quantity: number, sellerState = '00', buyerState = sellerState) {
  const line = workflowOf(terms.annexure).invoiceLine({ financial: terms.financial, milestone: m, quantity, description: '' });
  return taxBreakup(line.gross, terms.financial, sellerState, buyerState);
}

/* A student count that changed, with the amounts before and after (PRD §9.4). `who` null = the system. */
async function logCount(db: Db, who: By | null, m: MilestoneRow, b: BatchRow, terms: Terms, quantity: number, reason: string) {
  const limit = quantityLimit(b);
  const before = await amountsAt(db, m, b, terms, m.invoice_quantity);
  const after = await amountsAt(db, m, b, terms, quantity);
  await db.query(
    `INSERT INTO milestone_quantity_changes (batch_id, milestone_id, previous_quantity, new_quantity, previous_taxable, new_taxable,
       previous_total, new_total, quantity_limit, exceeds_limit, reason, changed_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [b.id, m.id, m.invoice_quantity, quantity, before.taxable, after.taxable, before.total, after.total, limit, quantity > limit, reason, who?.id ?? null],
  );
  return { before, after };
}

/*
 * After the number of students of a batch changed: its milestones without an invoice follow, unless a user set their count, and
 * each count that changed is logged like one changed by hand.
 */
export async function refreshCounts(db: Db, who: By | null, batchId: string, reason: string) {
  const read = () => rows<MilestoneRow>(`${MILESTONE} WHERE m.batch_id = $1 ORDER BY m.sequence`, [batchId], db);
  const before = new Map((await read()).map((m) => [m.id, m]));
  await refreshBatch(db, batchId);
  const b = await batchOf(db, batchId);
  for (const m of await read()) {
    const old = before.get(m.id);
    if (old && m.invoice_quantity > 0 && old.invoice_quantity !== m.invoice_quantity) await logCount(db, who, old, b, (await snapshotOf(db, m.snapshot_id)).terms, m.invoice_quantity, reason);
  }
}

/* Cancels an invoice (Q-3) within a transaction that does more, such as giving its batch another Annexure (Q-58). */
export async function cancelIn(tx: Db, who: By, id: string, reason: string) {
  await lockBatchOf(tx, 'invoices', id);
  const inv = await one<{ status: string; invoice_number: string; batch_id: string }>('SELECT status, invoice_number, batch_id FROM invoices WHERE id = $1 FOR UPDATE', [id], tx);
  if (!inv) throw AppError.notFound('Invoice not found');
  if (inv.status !== 'ISSUED') throw AppError.state('This invoice is already cancelled.');
  const received = (await one<{ n: string }>(`SELECT (${receivedSql('i')})::numeric(14,2)::text AS n FROM invoices i WHERE i.id = $1`, [id], tx))!.n;
  if (dec(received).gt(0)) throw AppError.state(`Payments of ₹${inr(received)} have been received on invoice ${inv.invoice_number}. Reverse them, with a reason, before cancelling it.`);
  await tx.query("UPDATE invoices SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1", [id, who.id, reason]);
  await audit(tx, who, { action: 'invoice.cancel', entity: 'invoice', recordId: id, reason, before: { status: 'ISSUED' }, after: { status: 'CANCELLED', invoice_number: inv.invoice_number } });
  await refreshBatch(tx, inv.batch_id);
}

/* The same for every milestone of a page of the grid that has no invoice yet: by milestone id. */
async function amountsOf(milestoneIds: string[]) {
  const out = new Map<string, { taxable: string; gst: string; total: string }>();
  if (!milestoneIds.length) return out;
  const open = await rows<MilestoneRow & { client_state: string | null }>(
    `${MILESTONE.replace('FROM batch_milestones m', `, coalesce(own.state_code, def.state_code) AS client_state
       FROM batch_milestones m JOIN batches b ON b.id = m.batch_id LEFT JOIN clients own ON own.id = b.client_id
       LEFT JOIN clients def ON def.is_default AND def.is_active AND b.client_id IS NULL`)} WHERE m.id = ANY($1::uuid[])`,
    [milestoneIds],
  );
  const terms = new Map(
    (await rows<{ id: string; terms: Terms }>('SELECT id, terms FROM batch_financial_snapshots WHERE id = ANY($1::uuid[])', [[...new Set(open.map((m) => m.snapshot_id))]])).map((s) => [s.id, s.terms]),
  );
  const seller = await one<{ state_code: string }>('SELECT state_code FROM company_profiles WHERE is_default AND is_active');
  for (const m of open) {
    const a = amountsFor(m, terms.get(m.snapshot_id)!, m.invoice_quantity, seller?.state_code, m.client_state ?? undefined);
    out.set(m.id, { taxable: a.taxable, gst: a.gst, total: a.total });
  }
  return out;
}

/* The PO printed on the invoice (OPEN_QUESTIONS Q-23): the client's PO number when entered, else the batch's issued SARTHI PO. */
async function poReference(db: Db, b: BatchRow): Promise<PoReference | null> {
  if (b.client_po_number) return { number: b.client_po_number, source: 'CLIENT', purchase_order_id: null, line_item: b.client_po_line_item, date: b.client_po_date ?? null };
  const po = await one<{ id: string; po_number: string; po_date: string }>(
    "SELECT id, po_number, po_date FROM purchase_orders WHERE batch_id = $1 AND status = 'ISSUED'",
    [b.id],
    db,
  );
  return po ? { number: po.po_number, source: 'SARTHI', purchase_order_id: po.id, line_item: b.client_po_line_item, date: po.po_date } : null;
}

/* The accounting code for services printed on the invoice (OPEN_QUESTIONS Q-41): the course's own, else the one in the settings. */
const sacCodeOf = async (db: Db, courseId: string): Promise<string | null> =>
  (await one<{ sac_code: string | null }>('SELECT sac_code FROM courses WHERE id = $1', [courseId], db))?.sac_code ?? (await getSettings(db)).invoice_sac_code;

const INVOICE_COLUMNS = (todayParam: string) => `i.id, i.invoice_number, i.invoice_date, i.due_date, i.status, i.batch_id, b.name AS batch_name, b.external_code,
    b.program_id, p.name AS program_name, b.course_id, c.name AS course_name, b.centre_id, ce.name AS centre_name, i.annexure_type_id, a.code AS annexure_code,
    a.name AS annexure_name, i.workflow, i.milestone_id, i.milestone_code, i.milestone_name, i.percentage::text, i.quantity,
    i.unit_price::text, i.supply_type, i.taxable_amount::text, i.cgst_amount::text, i.sgst_amount::text, i.igst_amount::text,
    i.gst_amount::text, i.total_amount::text,
    (${receivedSql('i')})::numeric(14,2)::text AS received,
    (CASE WHEN i.status = 'CANCELLED' THEN 0 ELSE i.total_amount - ${receivedSql('i')} END)::numeric(14,2)::text AS outstanding,
    CASE WHEN i.status = 'CANCELLED' THEN 'CANCELLED'
         WHEN ${receivedSql('i')} >= i.total_amount THEN 'PAID'
         WHEN ${todayParam}::date > i.due_date THEN 'OVERDUE'
         WHEN ${receivedSql('i')} > 0 THEN 'PARTIALLY_PAID'
         ELSE 'PAYMENT_PENDING' END AS payment_status,
    i.po_reference, i.purchase_order_id, i.company_profile_id, i.client_id, cl.name AS client_name, i.replaces_invoice_id,
    i.document_id, i.auto_issued, i.created_at, uc.name AS created_by_name, i.cancelled_at, ux.name AS cancelled_by_name, i.cancel_reason`;

const INVOICE_FROM = `FROM invoices i
  JOIN batches b ON b.id = i.batch_id
  JOIN programs p ON p.id = b.program_id
  JOIN courses c ON c.id = b.course_id
  JOIN annexure_types a ON a.id = i.annexure_type_id
  JOIN clients cl ON cl.id = i.client_id
  LEFT JOIN centres ce ON ce.id = b.centre_id
  LEFT JOIN users uc ON uc.id = i.created_by
  LEFT JOIN users ux ON ux.id = i.cancelled_by`;

export interface InvoiceRow {
  id: string;
  invoice_number: string;
  status: 'ISSUED' | 'CANCELLED';
  batch_id: string;
  milestone_id: string;
  taxable_amount: string;
  gst_amount: string;
  total_amount: string;
  received: string;
  outstanding: string;
  payment_status: string;
  document_id: string;
}

export async function getInvoice(id: string, db?: Db) {
  const inv = await one<InvoiceRow & { content: InvoiceContent }>(
    `SELECT ${INVOICE_COLUMNS('$2')}, i.content ${INVOICE_FROM} WHERE i.id = $1`,
    [id, today()],
    db,
  );
  if (!inv) throw AppError.notFound('Invoice not found');
  return inv;
}

export interface InvoiceQuery {
  page: number;
  limit: number;
  search?: string;
  program_id?: string;
  course_id?: string;
  centre_id?: string;
  batch_id?: string;
  annexure_type_id?: string;
  milestone_code?: string;
  status?: 'ISSUED' | 'CANCELLED';
  payment_status?: 'PAYMENT_PENDING' | 'PARTIALLY_PAID' | 'PAID' | 'OVERDUE' | 'CANCELLED';
  from?: string;
  to?: string;
}

interface GridMilestone {
  id: string;
  invoice: object | null;
}
export interface GridQuery {
  page: number;
  limit: number;
  search?: string;
  program_id?: string;
  course_id?: string;
  centre_id?: string;
  annexure_type_id?: string;
  milestone_status?: string;
}

/* A new invoice quantity, with its log row and audit row (PRD §9): in Change the count, or in Generate invoice. */
async function changeCount(tx: Db, who: By, m: MilestoneRow, b: BatchRow, quantity: number, reason: string, mayExceed: boolean) {
  if (b.status !== 'APPROVED') throw AppError.state('Only the milestones of an approved batch can be changed.');
  const limit = quantityLimit(b);
  const exceeds = quantity > limit;
  if (exceeds && !mayExceed)
    throw AppError.forbidden(`The quantity is above the approved limit of ${limit}. Exceeding it needs the permission "Exceed the approved quantity".`);
  const snap = await snapshotOf(tx, m.snapshot_id);
  const { before, after } = await logCount(tx, who, m, b, snap.terms, quantity, reason);
  await tx.query(
    "UPDATE batch_milestones SET invoice_quantity = $2, invoice_quantity_source = 'MANUAL', updated_at = now(), updated_by = $3 WHERE id = $1",
    [m.id, quantity, who.id],
  );
  await audit(tx, who, {
    action: 'milestone.invoice_quantity',
    entity: 'batch_milestone',
    recordId: m.id,
    reason,
    before: { invoice_quantity: m.invoice_quantity, taxable: before.taxable, total: before.total },
    after: { invoice_quantity: quantity, taxable: after.taxable, total: after.total, exceeds_limit: exceeds },
  });
}

/*
 * The changes of Generate invoice, in the transaction that issues it. A reason is needed for a new student count (PRD §9.5) and
 * for a reference that replaces another; one entered where there was none says where it came from.
 */
async function applyChanges(tx: Db, who: By, m: MilestoneRow, b: BatchRow, c: InvoiceChanges, mayExceed: boolean) {
  const fields = REFERENCES.filter((k) => c[k] !== undefined && (c[k] ?? null) !== (b[k] ?? null));
  const recount = c.quantity !== undefined && c.quantity !== m.invoice_quantity;
  /* The Engagement Order of the client billed takes the place of one typed for the batch without a reason (OPEN_QUESTIONS Q-72). */
  const ofClient = (await invoiceReferences(tx, { ...b, client_id: c.client_id ?? b.client_id })).client_engagement_order;
  const replaced = fields.filter((k) => b[k] != null && !(k === 'engagement_order' && ofClient && c[k] === ofClient));
  if (!c.reason && (recount || replaced.length))
    throw AppError.validation([{ field: 'body.reason', message: recount ? 'Give the reason for the new student count' : `Give the reason for changing ${REFERENCE_NAME[replaced[0]!]}` }]);
  const reason = c.reason ?? `Entered before the invoice of ${m.code} was generated`;
  if (fields.includes('client_id')) {
    const cl = await one<{ is_active: boolean }>('SELECT is_active FROM clients WHERE id = $1', [c.client_id], tx);
    if (!cl?.is_active) throw AppError.validation([{ field: 'body.client_id', message: cl ? 'This client is switched off' : 'Choose an existing client' }]);
  }
  if (fields.length) {
    await tx.query(
      `UPDATE batches SET ${fields.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now(), updated_by = $${fields.length + 2} WHERE id = $1`,
      [b.id, ...fields.map((k) => c[k] ?? null), who.id],
    );
    await audit(tx, who, {
      action: 'batch.update',
      entity: 'batch',
      recordId: b.id,
      before: Object.fromEntries(fields.map((k) => [k, b[k] ?? null])),
      after: Object.fromEntries(fields.map((k) => [k, c[k] ?? null])),
      reason,
    });
  }
  if (recount) await changeCount(tx, who, m, { ...b, client_id: c.client_id ?? b.client_id }, c.quantity!, reason, mayExceed);
}

/*
 * Issues the invoice of a milestone within a transaction. `keys` collects the stored PDFs: when the transaction fails, the caller
 * removes them.
 */
export async function issueIn(tx: Db, who: By, milestoneId: string, keys: string[], expectedTotal?: string, changes?: InvoiceChanges, mayExceed = false) {
  const locked = await lockMilestone(tx, milestoneId);
  let b = await batchOf(tx, locked.batch_id);
  const issued = await one<{ invoice_number: string }>("SELECT invoice_number FROM invoices WHERE milestone_id = $1 AND status = 'ISSUED'", [milestoneId], tx);
  if (issued) throw AppError.duplicate(`Invoice ${issued.invoice_number} is already issued for this milestone.`);
  /* What the user changed in Generate invoice: saved with the invoice, or not at all. */
  if (changes) {
    await applyChanges(tx, who, locked, b, changes, mayExceed);
    b = await batchOf(tx, locked.batch_id);
  }
  /* Every condition again, now (BR-11): the stored status may be older than the last change. */
  await refreshBatch(tx, b.id);
  const m = (await one<MilestoneRow>(`${MILESTONE} WHERE m.id = $1`, [milestoneId], tx))!;
  if (!m.can_generate)
    throw new AppError(
      409,
      m.status === 'NOT_ELIGIBLE' ? `Not eligible: ${m.not_eligible_reason ?? 'the milestone is not payable'}` : 'This milestone cannot be invoiced yet',
      ERROR_CODES.INVALID_STATE,
      (m.blockers.length ? m.blockers : [m.status]).map((message) => ({ message })),
    );
  const snap = await snapshotOf(tx, m.snapshot_id);
  if (snap.terms.annexure.id !== b.annexure_type_id) throw AppError.state('The Annexure type of the batch differs from its financial terms. Revise the terms first.');
  const seller = await invoiceSeller(tx);
  const buyer = await invoiceBuyer(tx, b.client_id);
  const annexure = (await one<{ invoice_description: string }>('SELECT invoice_description FROM annexure_types WHERE id = $1', [b.annexure_type_id], tx))!;
  const settings = await getSettings(tx);
  /* Q-66: no invoice with an empty reference. */
  const po = await poReference(tx, b);
  const missing = referencesMissing(b.engagement_order || buyer.engagement_order, po);
  if (missing.length) throw AppError.validation(missing, 'The invoice needs its references before it is issued (Generate invoice asks for them)');
  const date = changes?.invoice_date ?? today();
  if (changes?.invoice_date) checkInvoiceDate(date, m);
  const dueDate = addDays(date, m.payment_terms_days ?? settings.payment_terms_days);
  const replaced = await one<{ id: string; invoice_number: string }>(
    "SELECT id, invoice_number FROM invoices WHERE milestone_id = $1 AND status = 'CANCELLED' ORDER BY cancelled_at DESC LIMIT 1",
    [m.id],
    tx,
  );
  const taken = numberTaken(tx);
  const typed = changes?.invoice_number;
  if (typed && (await taken(typed))) throw AppError.validation([{ field: 'body.invoice_number', message: `${typed} is already the number of another invoice` }]);
  const number = typed ?? (await nextNumber(tx, 'INVOICE', settings.invoice_number_format, date, taken));
  if (number.length > INVOICE_NUMBER_MAX)
    throw AppError.state(`The next invoice number, ${number}, is longer than the ${INVOICE_NUMBER_MAX} characters GST allows. Shorten the invoice number format in the settings.`);
  const content = buildInvoiceContent({
    number,
    date,
    dueDate,
    terms: snap.terms,
    descriptionFormat: annexure.invoice_description,
    snapshotRevision: snap.revision,
    batch: b,
    milestone: m,
    seller,
    buyer,
    po,
    sacCode: await sacCodeOf(tx, snap.terms.course.id),
    termsAndConditions: settings.invoice_terms,
    footer: settings.invoice_footer,
    replaces: replaced,
    programmeFormat: settings.invoice_programme,
    basisFormat: settings.invoice_basis,
    declaration: settings.invoice_declaration,
  });
  if (expectedTotal !== undefined && !dec(expectedTotal).equals(content.tax.total))
    throw AppError.state(`The invoice is now ₹${inr(content.tax.total)} for ${content.line.quantity} students, not ₹${inr(expectedTotal)}. Nothing was issued: check it and generate it again.`);
  const pdf = await renderTaxInvoice(content, { logo: await logoOf(tx, seller.logo_document_id) });
  const saved = await saveFile('invoices', 'pdf', pdf);
  keys.push(saved.key);
  const id = randomUUID();
  const doc = (await one<{ id: string }>(
    `INSERT INTO documents (owner_type, owner_id, kind, file_name, mime_type, size_bytes, sha256, storage_key, uploaded_by)
     VALUES ('INVOICE', $1, 'INVOICE_PDF', $2, $3, $4, $5, $6, $7) RETURNING id`,
    [id, `${number.replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`, PDF_MIME, saved.size, saved.sha256, saved.key, who.id],
    tx,
  ))!;
  const t = content.tax;
  await tx.query(
    `INSERT INTO invoices (id, invoice_number, invoice_date, due_date, batch_id, milestone_id, snapshot_id, annexure_type_id, workflow,
       company_profile_id, client_id, purchase_order_id, po_reference, milestone_code, milestone_name, percentage, quantity, unit_price,
       tax_treatment, supply_type, taxable_amount, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount, gst_amount,
       total_amount, content, document_id, replaces_invoice_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26,
       $27, $28, $29, $30::jsonb, $31, $32, $33)`,
    [
      id, number, date, dueDate, b.id, m.id, m.snapshot_id, snap.terms.annexure.id, snap.terms.annexure.workflow, seller.id, buyer.id,
      content.po?.purchase_order_id ?? null, content.po?.number ?? null, m.code, m.name, m.percentage, content.line.quantity,
      content.line.unit_price, snap.terms.financial.tax_treatment, t.supply_type, t.taxable, t.cgst_rate, t.cgst, t.sgst_rate, t.sgst,
      t.igst_rate, t.igst, t.gst, t.total, json(content), doc.id, replaced?.id ?? null, who.id,
    ],
  );
  await audit(tx, who, {
    action: 'invoice.generate',
    entity: 'invoice',
    recordId: id,
    after: {
      invoice_number: number, ...(typed ? { number_typed: true } : {}), invoice_date: date, batch_id: b.id, milestone: m.code, workflow: snap.terms.annexure.workflow,
      quantity: content.line.quantity, taxable: t.taxable, gst: t.gst, total: t.total, replaces: replaced?.invoice_number ?? null,
      sha256: saved.sha256,
    },
  });
  await refreshBatch(tx, b.id);
  return getInvoice(id, tx);
}

/*
 * Issued invoices whose batch has other terms now than they were issued on (its fee was changed since), with what they would be
 * issued at: by milestone id. A milestone keeps its share; the student count is the one a new invoice would take.
 */
async function regenerationsOf(db: Db, milestoneIds: string[]) {
  const out = new Map<string, { snapshot_id: string; previous_fee: string; fee_per_student: string; previous_quantity: number; quantity: number; taxable: string; gst: string; total: string }>();
  if (!milestoneIds.length) return out;
  const old = await rows<{ id: string; batch_id: string; snapshot_id: string; terms: Terms; previous_fee: string; quantity: number; total: string }>(
    `SELECT m.id, m.batch_id, s.id AS snapshot_id, s.terms, was.terms->'financial'->>'fee_per_student' AS previous_fee, i.quantity, i.total_amount::text AS total
     FROM batch_milestones m
     JOIN batches b ON b.id = m.batch_id AND b.status = 'APPROVED'
     JOIN invoices i ON i.milestone_id = m.id AND i.status = 'ISSUED'
     JOIN batch_financial_snapshots was ON was.id = i.snapshot_id
     JOIN LATERAL (SELECT id, terms, annexure_type_id FROM batch_financial_snapshots WHERE batch_id = m.batch_id ORDER BY revision DESC LIMIT 1) s
       ON s.id <> i.snapshot_id AND s.annexure_type_id = i.annexure_type_id
     WHERE m.id = ANY($1::uuid[])`,
    [milestoneIds],
    db,
  );
  for (const o of old) {
    const m = (await one<MilestoneRow>(`${MILESTONE} WHERE m.id = $1`, [o.id], db))!;
    const b = await batchOf(db, o.batch_id);
    const quantity = m.invoice_quantity_source === 'DEFAULT' ? quantityLimit(b) || m.invoice_quantity : m.invoice_quantity;
    const { taxable, gst, total } = await amountsAt(db, m, b, o.terms, quantity);
    if (dec(total).equals(o.total)) continue;
    out.set(o.id, { snapshot_id: o.snapshot_id, previous_fee: o.previous_fee, fee_per_student: o.terms.financial.fee_per_student, previous_quantity: o.quantity, quantity, taxable, gst, total });
  }
  return out;
}

/* One row in the log for an invoice issued again: both numbers, with the fee, students and amounts before and after. */
export async function logRegenerated(tx: Db, who: By, oldId: string, newId: string, reason: string) {
  const [before, after] = await Promise.all(
    [oldId, newId].map((id) =>
      one<Record<string, unknown>>(
        `SELECT i.invoice_number, s.terms->'financial'->>'fee_per_student' AS fee_per_student, i.quantity, i.taxable_amount::text, i.gst_amount::text, i.total_amount::text
         FROM invoices i JOIN batch_financial_snapshots s ON s.id = i.snapshot_id WHERE i.id = $1`,
        [id],
        tx,
      ),
    ),
  );
  await audit(tx, who, { action: 'invoice.regenerate', entity: 'invoice', recordId: newId, reason, before: before!, after: after! });
}

export const invoicesService = {
  /*
   * The course-wise invoicing grid (PRD §8): a row per batch of a course, with its milestones as configured. A milestone without an
   * invoice says what it would be invoiced at now, on its own student count, and who changed that count last.
   */
  async grid(q: GridQuery) {
    const where: string[] = ["b.deleted_at IS NULL", "b.status IN ('APPROVED', 'CANCELLED')", 'EXISTS (SELECT 1 FROM batch_milestones x WHERE x.batch_id = b.id)'];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.search) add("(lower(b.name) LIKE ? OR lower(coalesce(b.external_code, '')) LIKE ? OR lower(c.name) LIKE ? OR lower(p.name) LIKE ? OR lower(coalesce(ce.name, '')) LIKE ?)", `%${q.search.toLowerCase()}%`);
    if (q.program_id) add('b.program_id = ?', q.program_id);
    if (q.course_id) add('b.course_id = ?', q.course_id);
    if (q.centre_id) add('b.centre_id = ?', q.centre_id);
    if (q.annexure_type_id) add('b.annexure_type_id = ?', q.annexure_type_id);
    if (q.milestone_status) add('EXISTS (SELECT 1 FROM batch_milestones x WHERE x.batch_id = b.id AND x.status = ?)', q.milestone_status);
    const from = `FROM batches b JOIN programs p ON p.id = b.program_id JOIN courses c ON c.id = b.course_id JOIN annexure_types a ON a.id = b.annexure_type_id
      LEFT JOIN centres ce ON ce.id = b.centre_id WHERE ${where.join(' AND ')}`;
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n ${from}`, params))!.n;
    /* What the filter adds up to, over every page. */
    const totals = (await one<{ ready: number; invoiced: string; received: string; receivable: string; overdue: string }>(
      `WITH shown AS (SELECT b.id ${from}),
            issued AS (SELECT i.total_amount AS total, i.due_date, ${receivedSql('i')} AS received FROM invoices i WHERE i.status = 'ISSUED' AND i.batch_id IN (SELECT id FROM shown))
       SELECT (SELECT count(*)::int FROM batch_milestones m WHERE m.can_generate AND m.batch_id IN (SELECT id FROM shown)) AS ready,
              coalesce(sum(total), 0)::numeric(16,2)::text AS invoiced, coalesce(sum(received), 0)::numeric(16,2)::text AS received,
              coalesce(sum(total - received), 0)::numeric(16,2)::text AS receivable,
              coalesce(sum(total - received) FILTER (WHERE due_date < $${params.length + 1}::date AND total > received), 0)::numeric(16,2)::text AS overdue
       FROM issued`,
      [...params, today()],
    ))!;
    params.push(q.limit, (q.page - 1) * q.limit);
    const data = await rows<{ batch_quantity: number; approved_quantity: number | null; milestones: GridMilestone[] }>(
      `SELECT b.id, b.name, b.external_code, b.status, b.program_id, p.name AS program_name, b.course_id, c.name AS course_name, b.annexure_type_id,
              a.code AS annexure_code, a.name AS annexure_name, b.batch_quantity, b.approved_quantity, b.start_date, b.end_date,
              b.centre_id, ce.name AS centre_name, b.external_started_at, b.external_ended_at, ${endFromSql('b')} AS end_from,
              coalesce((SELECT json_agg(json_build_object(
                  'id', m.id, 'sequence', m.sequence, 'code', m.code, 'name', m.name, 'percentage', m.percentage::text, 'status', m.status,
                  'can_generate', m.can_generate, 'blockers', m.blockers, 'expected_date', m.expected_date,
                  'invoice_quantity', m.invoice_quantity, 'not_eligible_reason', m.not_eligible_reason,
                  'quantity_change', (SELECT json_build_object('changes', count(*) OVER (), 'previous_quantity', q.previous_quantity,
                                        'new_quantity', q.new_quantity, 'changed_by_name', coalesce(u.name, 'System'), 'changed_at', q.changed_at)
                                      FROM milestone_quantity_changes q LEFT JOIN users u ON u.id = q.changed_by
                                      WHERE q.milestone_id = m.id ORDER BY q.changed_at DESC, q.id DESC LIMIT 1),
                  'invoice', (SELECT json_build_object('id', i.id, 'invoice_number', i.invoice_number, 'invoice_date', i.invoice_date,
                                'due_date', i.due_date, 'total_amount', i.total_amount::text,
                                'received', (${receivedSql('i')})::numeric(14,2)::text,
                                'outstanding', (i.total_amount - ${receivedSql('i')})::numeric(14,2)::text)
                              FROM invoices i WHERE i.milestone_id = m.id AND i.status = 'ISSUED')
                ) ORDER BY m.sequence) FROM batch_milestones m WHERE m.batch_id = b.id), '[]') AS milestones
       ${from} ORDER BY b.start_date DESC, lower(b.name), b.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    const amounts = await amountsOf(data.flatMap((b) => b.milestones.filter((m) => !m.invoice).map((m) => m.id)));
    const again = await regenerationsOf(database(), data.flatMap((b) => b.milestones.filter((m) => m.invoice).map((m) => m.id)));
    return {
      data: data.map((b) => ({ ...b, quantity_limit: quantityLimit(b), milestones: b.milestones.map((m) => ({ ...m, amounts: amounts.get(m.id) ?? null, regenerate: again.get(m.id) ?? null })) })),
      meta: { ...pageMeta(q.page, q.limit, total), max_milestones: Math.max(0, ...data.map((d) => d.milestones.length)), totals },
    };
  },

  /* ── Milestone details (PRD §8.6) ─────────────────────────────────────────────────────────────────────────────────── */
  async milestoneDetails(id: string, db?: Db) {
    const m = await one<MilestoneRow>(`${MILESTONE} WHERE m.id = $1`, [id], db);
    if (!m) throw AppError.notFound('Milestone not found');
    const dbx = db ?? database();
    const b = await batchOf(dbx, m.batch_id);
    const snap = await snapshotOf(dbx, m.snapshot_id);
    const t = snap.terms;
    const invoices = await rows<InvoiceRow & { invoice_date: string; due_date: string }>(
      `SELECT ${INVOICE_COLUMNS('$2')} ${INVOICE_FROM} WHERE i.milestone_id = $1 ORDER BY i.created_at DESC`,
      [id, today()],
      dbx,
    );
    const active = invoices.find((i) => i.status === 'ISSUED') ?? null;
    const placement = needsPlacement(workflowOf(t.annexure).rules, m);
    const approvals = !placement ? [] : await rows(
      `SELECT v.id, v.status, v.event_date, v.submitted_at, us.name AS submitted_by_name, v.decided_at, ud.name AS decided_by_name,
              v.decision_reason, p.placement_percentage::text
       FROM milestone_verifications v
       JOIN users us ON us.id = v.submitted_by
       LEFT JOIN users ud ON ud.id = v.decided_by
       LEFT JOIN placement_verifications p ON p.verification_id = v.id
       WHERE v.batch_id = $1 AND v.kind = 'PLACEMENT' ORDER BY v.submitted_at DESC`,
      [m.batch_id],
      dbx,
    );
    return {
      milestone: {
        id: m.id, sequence: m.sequence, code: m.code, name: m.name, description: m.description, percentage: m.percentage,
        eligibility_type: m.eligibility_type, eligibility_condition: m.eligibility_condition, expected_date: m.expected_date, status: m.status,
        can_generate: m.can_generate, blockers: m.blockers, not_eligible_reason: m.not_eligible_reason, needs_placement: placement,
        placement_threshold: m.placement_threshold,
      },
      batch: { id: b.id, name: b.name, external_code: b.external_code, status: b.status, start_date: b.start_date, end_date: b.end_date, client_po_number: b.client_po_number },
      references: await invoiceReferences(dbx, b),
      program: t.program,
      course: t.course,
      annexure: { id: t.annexure.id, code: t.annexure.code, name: t.annexure.name, workflow: t.annexure.workflow },
      quantities: {
        original: b.batch_quantity,
        approved: b.approved_quantity,
        students_from: b.students_from,
        invoice: m.invoice_quantity,
        source: m.invoice_quantity_source,
        limit: quantityLimit(b),
      },
      financial: { ...t.financial, snapshot_revision: snap.revision },
      amounts: active
        ? { from: 'INVOICE', taxable: active.taxable_amount, gst: active.gst_amount, total: active.total_amount }
        : { from: 'CALCULATED', ...(await amountsAt(dbx, m, b, t, m.invoice_quantity)) },
      sac_code: active
        ? (await one<{ sac_code: string | null }>("SELECT content->>'sac_code' AS sac_code FROM invoices WHERE id = $1", [active.id], dbx))!.sac_code
        : await sacCodeOf(dbx, t.course.id),
      invoice: active,
      /* What it would be issued again at, when the fee of the batch was changed after it; else null. */
      regenerate: active ? ((await regenerationsOf(dbx, [m.id])).get(m.id) ?? null) : null,
      payments: active ? await paymentsOf(dbx, active.id) : [],
      invoices,
      approvals,
      quantity_history: await quantityHistory(dbx, id),
    };
  },

  async quantityHistory(milestoneId: string) {
    const m = await one('SELECT 1 FROM batch_milestones WHERE id = $1', [milestoneId]);
    if (!m) throw AppError.notFound('Milestone not found');
    return quantityHistory(database(), milestoneId);
  },

  /* What the milestone would be invoiced at on another quantity (PRD §9.3) or for another client, before it is changed. Nothing is saved. */
  async quantityPreview(milestoneId: string, quantity: number, clientId?: string) {
    const m = await one<MilestoneRow>(`${MILESTONE} WHERE m.id = $1`, [milestoneId]);
    if (!m) throw AppError.notFound('Milestone not found');
    const db = database();
    const b = await batchOf(db, m.batch_id);
    const snap = await snapshotOf(db, m.snapshot_id);
    const limit = quantityLimit(b);
    const pick = ({ taxable, gst, total }: { taxable: string; gst: string; total: string }) => ({ taxable, gst, total });
    return {
      quantity,
      limit,
      exceeds_limit: quantity > limit,
      current: { quantity: m.invoice_quantity, ...pick(await amountsAt(db, m, b, snap.terms, m.invoice_quantity)) },
      amounts: pick(await amountsAt(db, m, clientId ? { client_id: clientId } : b, snap.terms, quantity)),
    };
  },

  /* ── Invoice quantity (PRD §9) ────────────────────────────────────────────────────────────────────────────────────── */
  updateQuantity(who: By, milestoneId: string, quantity: number, reason: string, mayExceed: boolean) {
    return transaction(async (tx) => {
      const m = await lockMilestone(tx, milestoneId);
      const b = await batchOf(tx, m.batch_id);
      const issued = await one<{ invoice_number: string }>("SELECT invoice_number FROM invoices WHERE milestone_id = $1 AND status = 'ISSUED'", [m.id], tx);
      if (issued)
        throw AppError.state(`Invoice ${issued.invoice_number} has been issued on this quantity and is not changed. Cancel it with a reason, then change the quantity and issue a replacement.`);
      if (m.invoice_quantity === quantity) throw AppError.state('The invoice quantity is already this.');
      await changeCount(tx, who, m, b, quantity, reason, mayExceed);
      await refreshBatch(tx, b.id);
      return invoicesService.milestoneDetails(m.id, tx);
    });
  },

  /* The number and date the next invoice of this milestone would get, and the dates it may have. Nothing is counted or saved. */
  async nextInvoice(milestoneId: string, on?: string) {
    const m = await one<MilestoneRow>(`${MILESTONE} WHERE m.id = $1`, [milestoneId]);
    if (!m) throw AppError.notFound('Milestone not found');
    const date = on ?? today();
    const db = database();
    return { invoice_number: await peekNumber(db, 'INVOICE', (await getSettings(db)).invoice_number_format, date, numberTaken(db)), invoice_date: date, earliest: m.expected_date, latest: today() };
  },

  /* ── Generate (PRD §21 step 8) ────────────────────────────────────────────────────────────────────────────────────── */
  /* `expectedTotal`: the total the user saw; if a quantity was changed since, nothing is issued and they are told. */
  async generate(who: By, milestoneId: string, expectedTotal?: string, changes?: InvoiceChanges, mayExceed = false) {
    const keys: string[] = [];
    try {
      return await transaction((tx) => issueIn(tx, who, milestoneId, keys, expectedTotal, changes, mayExceed));
    } catch (err) {
      for (const key of keys) await removeFile(key);
      if (violated(err) === 'uq_invoices_number') throw AppError.duplicate('Another invoice has just taken this number. Nothing was issued: generate it again.');
      if (violated(err) === 'uq_invoices_issued') throw AppError.duplicate('An invoice is already issued for this milestone.');
      throw err;
    }
  },

  /* ── Cancel (PRD §17) ─────────────────────────────────────────────────────────────────────────────────────────────── */
  cancel(who: By, id: string, reason: string) {
    return transaction(async (tx) => {
      await cancelIn(tx, who, id, reason);
      return getInvoice(id, tx);
    });
  },

  /* ── Regenerate: the fee of the batch was changed after the invoice was issued (project owner, 2026-12-29) ───────────── */
  async regenerate(who: By, id: string, reason: string, expectedTotal: string, own: NumberAndDate = {}) {
    const keys: string[] = [];
    try {
      return await transaction(async (tx) => {
        await lockBatchOf(tx, 'invoices', id);
        const inv = await getInvoice(id, tx);
        const now = inv.status === 'ISSUED' ? (await regenerationsOf(tx, [inv.milestone_id])).get(inv.milestone_id) : null;
        if (inv.status === 'ISSUED' && !now) throw AppError.state(`Nothing to regenerate: ${inv.invoice_number} already has the present amount of its batch.`);
        await cancelIn(tx, who, id, reason);
        await tx.query('UPDATE batch_milestones SET snapshot_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [inv.milestone_id, now!.snapshot_id, who.id]);
        const next = await issueIn(tx, who, inv.milestone_id, keys, expectedTotal, own);
        await logRegenerated(tx, who, id, next.id, reason);
        return next;
      });
    } catch (err) {
      for (const key of keys) await removeFile(key);
      if (violated(err) === 'uq_invoices_number') throw AppError.duplicate('Another invoice has just taken this number. Nothing was changed: regenerate it again.');
      throw err;
    }
  },

  /* ── Invoice history (PRD §21) ────────────────────────────────────────────────────────────────────────────────────── */
  async list(q: InvoiceQuery) {
    const where: string[] = [];
    const params: unknown[] = [today()];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.search) add('(lower(x.invoice_number) LIKE ? OR lower(x.batch_name) LIKE ? OR lower(coalesce(x.external_code, \'\')) LIKE ? OR lower(coalesce(x.po_reference, \'\')) LIKE ?)', `%${q.search.toLowerCase()}%`);
    if (q.program_id) add('x.program_id = ?', q.program_id);
    if (q.course_id) add('x.course_id = ?', q.course_id);
    if (q.centre_id) add('x.centre_id = ?', q.centre_id);
    if (q.batch_id) add('x.batch_id = ?', q.batch_id);
    if (q.annexure_type_id) add('x.annexure_type_id = ?', q.annexure_type_id);
    if (q.milestone_code) add('x.milestone_code = ?', q.milestone_code);
    if (q.status) add('x.status = ?', q.status);
    if (q.payment_status) add('x.payment_status = ?', q.payment_status);
    if (q.from) add('x.invoice_date >= ?::date', q.from);
    if (q.to) add('x.invoice_date <= ?::date', q.to);
    const base = `(SELECT ${INVOICE_COLUMNS('$1')} ${INVOICE_FROM}) x ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    const totals = (await one<{ n: number; total: string; received: string; outstanding: string }>(
      `SELECT count(*)::int AS n, coalesce(sum(x.total_amount::numeric) FILTER (WHERE x.status = 'ISSUED'), 0)::numeric(14,2)::text AS total,
              coalesce(sum(x.received::numeric), 0)::numeric(14,2)::text AS received,
              coalesce(sum(x.outstanding::numeric), 0)::numeric(14,2)::text AS outstanding
       FROM ${base}`,
      params,
    ))!;
    params.push(q.limit, (q.page - 1) * q.limit);
    const data = await rows(`SELECT x.* FROM ${base} ORDER BY x.invoice_date DESC, x.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { data, meta: { ...pageMeta(q.page, q.limit, totals.n), totals: { total: totals.total, received: totals.received, outstanding: totals.outstanding } } };
  },

  async get(id: string) {
    const inv = await getInvoice(id);
    return { ...inv, regenerate: inv.status === 'ISSUED' ? ((await regenerationsOf(database(), [inv.milestone_id])).get(inv.milestone_id) ?? null) : null };
  },

  /* The logo its PDF was printed with; a new one of the company does not change an issued invoice. */
  async logo(id: string) {
    const d = await one<{ storage_key: string; mime_type: string }>(
      "SELECT d.storage_key, d.mime_type FROM invoices i JOIN documents d ON d.id = (i.content->'seller'->>'logo_document_id')::uuid WHERE i.id = $1",
      [id],
    );
    if (!d) throw AppError.notFound('The invoice has no logo');
    return { bytes: await readBytes(d.storage_key), mime_type: d.mime_type };
  },

  async download(id: string) {
    const inv = await getInvoice(id);
    const d = (await one<{ file_name: string; mime_type: string; size_bytes: number; storage_key: string; sha256: string }>(
      'SELECT file_name, mime_type, size_bytes, storage_key, sha256 FROM documents WHERE id = $1',
      [inv.document_id],
    ))!;
    return { ...d, invoice_number: inv.invoice_number, stream: readFile(d.storage_key) };
  },

  /*
   * The invoice as a Word file, made on request from what was stored when it was issued: so it says the same as the PDF, also for
   * the invoices issued before. The PDF stays the invoice as issued; a Word file changed by somebody changes nothing here.
   */
  async word(id: string) {
    const inv = await getInvoice(id);
    const bytes = await renderTaxInvoiceDocx(inv.content, { logo: await logoOf(database(), inv.content.seller.logo_document_id) });
    return { bytes, mime_type: DOCX_MIME, file_name: `${inv.invoice_number.replace(/[^A-Za-z0-9._-]+/g, '-')}.docx`, invoice_number: inv.invoice_number };
  },

  async history(id: string) {
    const inv = await getInvoice(id);
    const log = await rows(
      `SELECT id, action, entity, record_id, before, after, reason, user_name, created_at FROM audit_logs
       WHERE ((entity = 'invoice' AND record_id = $1)
          OR (action = 'invoice.regenerate' AND record_id IN (SELECT id::text FROM invoices WHERE replaces_invoice_id = $1::uuid))
          OR (entity = 'payment' AND record_id IN (SELECT id::text FROM invoice_payments WHERE invoice_id = $1::uuid)))
         AND ${CHANGES_ONLY}
       ORDER BY created_at DESC, id DESC LIMIT 500`,
      [id],
    );
    return { invoice: inv, changes: log, payments: await paymentsOf(undefined, id), quantity_history: await quantityHistory(database(), inv.milestone_id) };
  },
};

async function quantityHistory(db: Db, milestoneId: string) {
  return rows(
    `SELECT q.id, q.previous_quantity, q.new_quantity, q.previous_taxable::text, q.new_taxable::text, q.previous_total::text, q.new_total::text,
            q.quantity_limit, q.exceeds_limit, q.reason, coalesce(u.name, 'System') AS changed_by_name, q.changed_at
     FROM milestone_quantity_changes q LEFT JOIN users u ON u.id = q.changed_by WHERE q.milestone_id = $1 ORDER BY q.changed_at DESC, q.id DESC`,
    [milestoneId],
    db,
  );
}
