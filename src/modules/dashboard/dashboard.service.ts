import { database, rows, type Db } from '../../db/database';
import { workflowOf } from '../../domain/invoicing';
import { taxBreakup } from '../../domain/invoicing/calculation';
import type { Terms } from '../../domain/milestones/engine';
import type { MilestoneStatus, MilestoneTerms } from '../../domain/milestones/types';
import { AppError } from '../../http/errors';
import { pageMeta } from '../../http/respond';
import { addDays, today } from '../../lib/dates';
import { dec, money, sum, type Dec } from '../../lib/money';
import { receivedSql } from '../invoices/received';
import { PAYMENT_COLUMNS, PAYMENT_FROM } from '../payments/payments.query';
import { getSettings } from '../settings/settings';

/*
 * Higher Authority dashboard (PRD §13) and the invoicing dashboard.
 *
 * Every component is built from one ledger with one row per batch milestone: the milestone (configured percentage, status,
 * expected date, invoice quantity), its active invoice with what has been received on it, and, while it has no invoice, what it
 * is expected to be invoiced at (the batch's Annexure service on its snapshot terms and current quantity). The filters (§13.11)
 * are applied to that ledger once, so every card, table and chart answers the same question, and a milestone is never counted
 * twice (§13.9): it is either an invoice (actual amounts) or an expectation (expected amounts), never both.
 *
 * The date range applies to each milestone's date: its invoice date once invoiced, otherwise its expected date (Q-36).
 */
export type PaymentStatus = 'PAYMENT_PENDING' | 'PARTIALLY_PAID' | 'PAID' | 'OVERDUE';

export interface DashboardFilter {
  from?: string;
  to?: string;
  program_id?: string;
  course_id?: string;
  centre_id?: string;
  batch_id?: string;
  annexure_type_id?: string;
  milestone_code?: string;
  invoice_status?: 'GENERATED' | 'NOT_GENERATED';
  payment_status?: PaymentStatus;
}

export interface LedgerRow {
  milestone_id: string;
  batch_id: string;
  batch_name: string;
  /* Its batch id in the system it comes from. */
  external_code: string | null;
  batch_status: string;
  batch_quantity: number;
  approved_quantity: number | null;
  start_date: string;
  end_date: string;
  program_id: string;
  program_name: string;
  course_id: string;
  course_name: string;
  /* null: no centre is known for the batch. */
  centre_id: string | null;
  centre_name: string | null;
  district_name: string | null;
  annexure_type_id: string;
  annexure_code: string;
  annexure_name: string;
  sequence: number;
  code: string;
  name: string;
  percentage: string;
  eligibility_type: string;
  eligibility_condition: string;
  status: MilestoneStatus;
  not_eligible_reason: string | null;
  expected_date: string | null;
  invoice_quantity: number;
  invoice: null | {
    id: string;
    invoice_number: string;
    invoice_date: string;
    due_date: string;
    quantity: number;
    taxable: string;
    gst: string;
    total: string;
    received: string;
    outstanding: string;
    payment_status: PaymentStatus;
  };
  expected: null | { taxable: string; gst: string; total: string };
  date: string | null;
}

type Raw = Omit<LedgerRow, 'invoice' | 'expected' | 'date'> & {
  snapshot_id: string;
  invoice_id: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  due_date: string | null;
  invoice_qty: number | null;
  inv_taxable: string | null;
  inv_gst: string | null;
  inv_total: string | null;
  received: string;
};

/* An invoiced milestone's status follows its invoice as of today, not as of the last refresh, so it never disagrees with payment_status. */
const INVOICED_STATUS: Record<PaymentStatus, MilestoneStatus> = { PAYMENT_PENDING: 'GENERATED', PARTIALLY_PAID: 'PARTIALLY_PAID', PAID: 'PAID', OVERDUE: 'OVERDUE' };

const paymentStatus = (outstanding: Dec, received: string, dueDate: string, now: string): PaymentStatus =>
  outstanding.lte(0) ? 'PAID' : now > dueDate ? 'OVERDUE' : dec(received).gt(0) ? 'PARTIALLY_PAID' : 'PAYMENT_PENDING';

/* What a milestone not yet invoiced is expected to be invoiced at; none when it will not be (cancelled, not eligible) or cannot be. */
function expectedAmounts(r: Raw, terms: Terms | undefined) {
  if (!terms || r.status === 'CANCELLED' || r.status === 'NOT_ELIGIBLE' || r.invoice_quantity <= 0) return null;
  try {
    const line = workflowOf(terms.annexure).invoiceLine({
      financial: terms.financial,
      milestone: r as unknown as MilestoneTerms,
      quantity: r.invoice_quantity,
      description: '',
    });
    /* Same state on both sides: the total and the GST are the same either way; only their split differs. */
    const t = taxBreakup(line.gross, terms.financial, '00', '00');
    return { taxable: t.taxable, gst: t.gst, total: t.total };
  } catch {
    return null;
  }
}

export async function ledger(f: DashboardFilter, db: Db = database()): Promise<LedgerRow[]> {
  const where = ['b.deleted_at IS NULL'];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    where.push(sql.replaceAll('?', `$${params.length}`));
  };
  if (f.program_id) add('b.program_id = ?', f.program_id);
  if (f.course_id) add('b.course_id = ?', f.course_id);
  if (f.centre_id) add('b.centre_id = ?', f.centre_id);
  if (f.batch_id) add('b.id = ?', f.batch_id);
  if (f.annexure_type_id) add('b.annexure_type_id = ?', f.annexure_type_id);
  if (f.milestone_code) add('m.code = ?', f.milestone_code);
  const raw = await rows<Raw>(
    `SELECT m.id AS milestone_id, m.batch_id, m.snapshot_id, m.sequence, m.code, m.name, m.percentage::text, m.eligibility_type, m.eligibility_condition,
            m.status, m.not_eligible_reason, m.expected_date, m.invoice_quantity,
            b.name AS batch_name, b.external_code, b.status AS batch_status, b.batch_quantity, b.approved_quantity, b.start_date, b.end_date,
            b.program_id, p.name AS program_name, b.course_id, c.name AS course_name, b.centre_id, ce.name AS centre_name, ce.district_name, b.annexure_type_id, a.code AS annexure_code, a.name AS annexure_name,
            i.id AS invoice_id, i.invoice_number, i.invoice_date, i.due_date, i.quantity AS invoice_qty, i.taxable_amount::text AS inv_taxable,
            i.gst_amount::text AS inv_gst, i.total_amount::text AS inv_total, (${receivedSql('i')})::numeric(14,2)::text AS received
     FROM batch_milestones m
     JOIN batches b ON b.id = m.batch_id
     JOIN programs p ON p.id = b.program_id
     JOIN courses c ON c.id = b.course_id
     JOIN annexure_types a ON a.id = b.annexure_type_id
     LEFT JOIN centres ce ON ce.id = b.centre_id
     LEFT JOIN invoices i ON i.milestone_id = m.id AND i.status = 'ISSUED'
     WHERE ${where.join(' AND ')}
     ORDER BY lower(p.name), lower(c.name), lower(b.name), b.id, m.sequence`,
    params,
    db,
  );
  const snapshotIds = [...new Set(raw.filter((r) => !r.invoice_id).map((r) => r.snapshot_id))];
  const terms = new Map(
    snapshotIds.length
      ? (await rows<{ id: string; terms: Terms }>('SELECT id, terms FROM batch_financial_snapshots WHERE id = ANY($1::uuid[])', [snapshotIds], db)).map((s) => [s.id, s.terms])
      : [],
  );
  const now = today();
  const out: LedgerRow[] = [];
  for (const r of raw) {
    let invoice: LedgerRow['invoice'] = null;
    if (r.invoice_id) {
      const outstanding = dec(r.inv_total!).minus(r.received);
      invoice = {
        id: r.invoice_id,
        invoice_number: r.invoice_number!,
        invoice_date: r.invoice_date!,
        due_date: r.due_date!,
        quantity: r.invoice_qty!,
        taxable: r.inv_taxable!,
        gst: r.inv_gst!,
        total: r.inv_total!,
        received: r.received,
        outstanding: money(outstanding),
        payment_status: paymentStatus(outstanding, r.received, r.due_date!, now),
      };
    }
    const row: LedgerRow = {
      milestone_id: r.milestone_id, batch_id: r.batch_id, batch_name: r.batch_name, external_code: r.external_code, batch_status: r.batch_status, batch_quantity: r.batch_quantity,
      approved_quantity: r.approved_quantity, start_date: r.start_date, end_date: r.end_date, program_id: r.program_id, program_name: r.program_name,
      course_id: r.course_id, course_name: r.course_name, centre_id: r.centre_id, centre_name: r.centre_name, district_name: r.district_name,
      annexure_type_id: r.annexure_type_id, annexure_code: r.annexure_code, annexure_name: r.annexure_name, sequence: r.sequence, code: r.code, name: r.name, percentage: r.percentage, eligibility_type: r.eligibility_type,
      eligibility_condition: r.eligibility_condition, status: invoice ? INVOICED_STATUS[invoice.payment_status] : r.status, not_eligible_reason: r.not_eligible_reason, expected_date: r.expected_date,
      invoice_quantity: r.invoice_quantity,
      invoice,
      expected: invoice ? null : expectedAmounts(r, terms.get(r.snapshot_id)),
      date: invoice?.invoice_date ?? r.expected_date,
    };
    if (f.from && (!row.date || row.date < f.from)) continue;
    if (f.to && (!row.date || row.date > f.to)) continue;
    if (f.invoice_status === 'GENERATED' && !invoice) continue;
    if (f.invoice_status === 'NOT_GENERATED' && invoice) continue;
    if (f.payment_status && invoice?.payment_status !== f.payment_status) continue;
    out.push(row);
  }
  return out;
}

/* ── Building blocks ─────────────────────────────────────────────────────────────────────────────────────────────────── */
export const total = <T>(list: T[], pick: (x: T) => string | null | undefined) => money(sum(list.map((x) => pick(x) ?? '0')));
export const invoiced = (l: LedgerRow[]) => l.filter((r) => r.invoice);

function money3(l: LedgerRow[]) {
  const inv = invoiced(l);
  return {
    invoices: inv.length,
    invoice_amount: total(inv, (r) => r.invoice!.total),
    received: total(inv, (r) => r.invoice!.received),
    outstanding: total(inv, (r) => r.invoice!.outstanding),
  };
}

export function groupBy<T>(list: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of list) {
    const k = key(x);
    const g = m.get(k);
    if (g) g.push(x);
    else m.set(k, [x]);
  }
  return m;
}

/* A to Z; what has no centre comes last. */
export const byCentre = (a: { centre_name: string | null }, b: { centre_name: string | null }) =>
  a.centre_name === null || b.centre_name === null ? Number(a.centre_name === null) - Number(b.centre_name === null) : a.centre_name.localeCompare(b.centre_name);

export const distinctBatches = (l: LedgerRow[]) => [...groupBy(l, (r) => r.batch_id).values()].map((g) => g[0]!);
export const studentQuantity = (l: LedgerRow[]) => distinctBatches(l).reduce((a, b) => a + b.batch_quantity, 0);

export type ReceivableCategory = 'EXPECTED_NOT_INVOICED' | 'INVOICED_PAYMENT_PENDING' | 'PARTIALLY_PAID';

type Receivable = ReturnType<typeof ident> & {
  category: ReceivableCategory;
  expected_due_date: string;
  expected_student_quantity: number;
  expected_invoice_amount: string;
  gst: string;
  expected_total_amount: string;
  expected_payment_amount: string;
  received: string;
  outstanding: string;
  invoice_id: string | null;
  invoice_number: string | null;
  current_status: MilestoneStatus;
};

/* What is expected to come in from today to today + days (PRD §13.8–13.9). Overdue and Paid invoices, Not Eligible and
   cancelled milestones are not receivables of the window; a milestone is either an invoice or an expectation, never both. */
export function receivablesOf(l: LedgerRow[], days: number) {
  const from = today();
  const to = addDays(from, days);
  const out: Receivable[] = [];
  for (const r of l) {
    if (r.invoice) {
      const i = r.invoice;
      if (dec(i.outstanding).lte(0) || i.due_date < from || i.due_date > to) continue;
      out.push({
        ...ident(r),
        category: dec(i.received).gt(0) ? 'PARTIALLY_PAID' : 'INVOICED_PAYMENT_PENDING',
        expected_due_date: i.due_date,
        expected_student_quantity: i.quantity,
        expected_invoice_amount: i.taxable,
        gst: i.gst,
        expected_total_amount: i.total,
        expected_payment_amount: i.outstanding,
        received: i.received,
        outstanding: i.outstanding,
        invoice_id: i.id,
        invoice_number: i.invoice_number,
        current_status: r.status,
      });
    } else if (r.expected && r.expected_date && ['NOT_DUE', 'UPCOMING', 'DUE'].includes(r.status) && r.expected_date >= from && r.expected_date <= to) {
      out.push({
        ...ident(r),
        category: 'EXPECTED_NOT_INVOICED',
        expected_due_date: r.expected_date,
        expected_student_quantity: r.invoice_quantity,
        expected_invoice_amount: r.expected.taxable,
        gst: r.expected.gst,
        expected_total_amount: r.expected.total,
        expected_payment_amount: r.expected.total,
        received: '0.00',
        outstanding: r.expected.total,
        invoice_id: null,
        invoice_number: null,
        current_status: r.status,
      });
    }
  }
  out.sort((a, b) => (a.expected_due_date < b.expected_due_date ? -1 : a.expected_due_date > b.expected_due_date ? 1 : a.sequence - b.sequence));
  const by = (c: ReceivableCategory) => out.filter((x) => x.category === c);
  return {
    from,
    to,
    rows: out,
    totals: {
      count: out.length,
      expected_payment_amount: total(out, (x) => x.expected_payment_amount),
      expected_not_invoiced: total(by('EXPECTED_NOT_INVOICED'), (x) => x.expected_payment_amount),
      invoiced_payment_pending: total(by('INVOICED_PAYMENT_PENDING'), (x) => x.expected_payment_amount),
      partially_paid: total(by('PARTIALLY_PAID'), (x) => x.expected_payment_amount),
    },
  };
}

function ident(r: LedgerRow) {
  return {
    milestone_id: r.milestone_id, batch_id: r.batch_id, batch_name: r.batch_name, external_code: r.external_code, program_id: r.program_id, program_name: r.program_name,
    course_id: r.course_id, course_name: r.course_name, centre_id: r.centre_id, centre_name: r.centre_name,
    annexure_type_id: r.annexure_type_id, annexure_code: r.annexure_code, annexure_name: r.annexure_name, sequence: r.sequence, milestone_code: r.code, milestone_name: r.name, percentage: r.percentage,
  };
}

function milestoneLine(r: LedgerRow) {
  const counted = r.invoice ?? null;
  const expected = r.expected;
  return {
    ...ident(r),
    status: r.status,
    due_date: counted?.due_date ?? r.expected_date,
    amount_source: counted ? 'INVOICE' : expected ? 'EXPECTED' : null,
    invoice_quantity: counted?.quantity ?? r.invoice_quantity,
    invoice_amount: counted?.total ?? expected?.total ?? null,
    received: counted?.received ?? '0.00',
    outstanding: counted ? counted.outstanding : expected ? expected.total : '0.00',
    payment_status: counted?.payment_status ?? null,
    invoice_id: counted?.id ?? null,
    invoice_number: counted?.invoice_number ?? null,
    invoice_date: counted?.invoice_date ?? null,
    not_eligible_reason: r.not_eligible_reason,
  };
}

const page = <T>(list: T[], p: { page: number; limit: number }) => ({
  data: list.slice((p.page - 1) * p.limit, p.page * p.limit),
  meta: pageMeta(p.page, p.limit, list.length),
});

/* ── Components ──────────────────────────────────────────────────────────────────────────────────────────────────────── */
export const dashboardService = {
  /* §13.2 */
  async summary(f: DashboardFilter) {
    const l = await ledger(f);
    const window = (await getSettings()).upcoming_window_days;
    const m = money3(l);
    const overdue = invoiced(l).filter((r) => r.invoice!.payment_status === 'OVERDUE');
    return {
      total_programs: new Set(l.map((r) => r.program_id)).size,
      total_courses: new Set(l.map((r) => r.course_id)).size,
      total_batches: distinctBatches(l).length,
      total_batch_student_quantity: studentQuantity(l),
      total_invoice_amount: m.invoice_amount,
      total_payment_received: m.received,
      total_outstanding_amount: m.outstanding,
      total_upcoming_receivables: receivablesOf(l, window).totals.expected_payment_amount,
      upcoming_window_days: window,
      total_overdue_amount: total(overdue, (r) => r.invoice!.outstanding),
      total_generated_invoices: m.invoices,
    };
  },

  /* §13.3 */
  async batches(f: DashboardFilter, p: { page: number; limit: number }) {
    const l = await ledger(f);
    const list = [...groupBy(l, (r) => r.batch_id).values()].map((g) => {
      const b = g[0]!;
      return {
        batch_id: b.batch_id, batch_name: b.batch_name, external_code: b.external_code, batch_status: b.batch_status, program_id: b.program_id, program_name: b.program_name,
        course_id: b.course_id, course_name: b.course_name, centre_id: b.centre_id, centre_name: b.centre_name, annexure_code: b.annexure_code, annexure_name: b.annexure_name,
        student_quantity: b.batch_quantity, approved_quantity: b.approved_quantity, ...money3(g),
      };
    });
    const r = page(list, p);
    return { data: r.data, meta: { ...r.meta, totals: money3(l) } };
  },

  /* §13.3, on clicking a batch. Payment and quantity history only for those allowed to see them (§14). */
  async batch(batchId: string, show: { payments: boolean; quantities: boolean }) {
    const l = await ledger({ batch_id: batchId });
    if (!l.length) throw AppError.notFound('Batch not found on the dashboard (it has no milestones yet)');
    const b = l[0]!;
    const invoiceIds = invoiced(l).map((r) => r.invoice!.id);
    return {
      batch: {
        id: b.batch_id, name: b.batch_name, external_code: b.external_code, status: b.batch_status, program_name: b.program_name, course_name: b.course_name, centre_name: b.centre_name, district_name: b.district_name,
        annexure_code: b.annexure_code, annexure_name: b.annexure_name, start_date: b.start_date, end_date: b.end_date, original_quantity: b.batch_quantity, approved_quantity: b.approved_quantity,
      },
      milestones: l.map((r) => ({
        ...milestoneLine(r),
        configuration: { percentage: r.percentage, eligibility_type: r.eligibility_type, eligibility_condition: r.eligibility_condition },
      })),
      totals: money3(l),
      payments: show.payments && invoiceIds.length
        ? await rows(`SELECT ${PAYMENT_COLUMNS} ${PAYMENT_FROM} WHERE p.invoice_id = ANY($1::uuid[]) ORDER BY p.created_at DESC, p.transaction_number DESC`, [invoiceIds])
        : show.payments ? [] : undefined,
      quantity_history: show.quantities
        ? await rows(
            `SELECT q.id, m.code AS milestone_code, q.previous_quantity, q.new_quantity, q.previous_total::text, q.new_total::text, q.exceeds_limit,
                    q.reason, coalesce(u.name, 'System') AS changed_by_name, q.changed_at
             FROM milestone_quantity_changes q JOIN batch_milestones m ON m.id = q.milestone_id LEFT JOIN users u ON u.id = q.changed_by
             WHERE q.batch_id = $1 ORDER BY q.changed_at DESC, q.id DESC`,
            [batchId],
          )
        : undefined,
    };
  },

  /* §13.4 */
  async programs(f: DashboardFilter) {
    const l = await ledger(f);
    const window = (await getSettings()).upcoming_window_days;
    return [...groupBy(l, (r) => r.program_id).values()].map((g) => ({
      program_id: g[0]!.program_id,
      program_name: g[0]!.program_name,
      total_courses: new Set(g.map((r) => r.course_id)).size,
      total_batches: distinctBatches(g).length,
      total_student_quantity: studentQuantity(g),
      ...money3(g),
      upcoming_receivables: receivablesOf(g, window).totals.expected_payment_amount,
    }));
  },

  /* §13.5 */
  async courses(f: DashboardFilter) {
    const l = await ledger(f);
    return [...groupBy(l, (r) => r.course_id).values()].map((g) => ({
      course_id: g[0]!.course_id,
      course_name: g[0]!.course_name,
      program_id: g[0]!.program_id,
      program_name: g[0]!.program_name,
      total_batches: distinctBatches(g).length,
      total_student_quantity: studentQuantity(g),
      ...money3(g),
    }));
  },

  /* The same by centre; batches without one are together in a row of their own. */
  async centres(f: DashboardFilter) {
    const l = await ledger(f);
    const window = (await getSettings()).upcoming_window_days;
    return [...groupBy(l, (r) => r.centre_id ?? '').values()]
      .map((g) => ({
        centre_id: g[0]!.centre_id,
        centre_name: g[0]!.centre_name,
        district_name: g[0]!.district_name,
        total_courses: new Set(g.map((r) => r.course_id)).size,
        total_batches: distinctBatches(g).length,
        total_student_quantity: studentQuantity(g),
        ...money3(g),
        upcoming_receivables: receivablesOf(g, window).totals.expected_payment_amount,
      }))
      .sort((a, b) => byCentre(a, b));
  },

  /* §13.6: only the milestone columns that are configured for the batches shown. */
  async quantities(f: DashboardFilter, p: { page: number; limit: number }) {
    const l = await ledger(f);
    const columns = [...new Set(l.map((r) => r.sequence))].sort((a, b) => a - b).map((s) => ({ sequence: s, label: `M${s}` }));
    const list = [...groupBy(l, (r) => r.batch_id).values()].map((g) => ({
      batch_id: g[0]!.batch_id,
      batch_name: g[0]!.batch_name,
      external_code: g[0]!.external_code,
      program_name: g[0]!.program_name,
      course_name: g[0]!.course_name,
      centre_name: g[0]!.centre_name,
      annexure_code: g[0]!.annexure_code,
      original_quantity: g[0]!.batch_quantity,
      approved_quantity: g[0]!.approved_quantity,
      milestones: g.map((r) => ({ sequence: r.sequence, code: r.code, quantity: r.invoice?.quantity ?? r.invoice_quantity, invoiced: !!r.invoice })),
    }));
    const r = page(list, p);
    return { data: r.data, meta: { ...r.meta, columns } };
  },

  /* §13.7 */
  async milestones(f: DashboardFilter, p: { page: number; limit: number }) {
    const l = await ledger(f);
    const r = page(l.map(milestoneLine), p);
    const counts: Record<string, number> = {};
    for (const x of l) counts[x.status] = (counts[x.status] ?? 0) + 1;
    return { data: r.data, meta: { ...r.meta, status_counts: counts } };
  },

  /* §13.8 (7 days) and §13.9 (30 days) */
  async receivables(f: DashboardFilter, days: number) {
    return receivablesOf(await ledger(f), days);
  },

  /* §13.10 */
  async outstanding(f: DashboardFilter) {
    const l = await ledger(f);
    const section = (list: LedgerRow[], amount: (r: LedgerRow) => string | null | undefined) => ({
      count: list.length,
      amount: total(list, amount),
      rows: list.map(milestoneLine),
    });
    const by = (s: PaymentStatus) => invoiced(l).filter((r) => r.invoice!.payment_status === s);
    return {
      due_for_generation: section(l.filter((r) => !r.invoice && r.status === 'DUE'), (r) => r.expected?.total),
      payment_pending: section(by('PAYMENT_PENDING'), (r) => r.invoice!.outstanding),
      partially_paid: section(by('PARTIALLY_PAID'), (r) => r.invoice!.outstanding),
      overdue: section(by('OVERDUE'), (r) => r.invoice!.outstanding),
      fully_paid: section(by('PAID'), (r) => r.invoice!.received),
      /* Shown for information; never counted as a receivable. */
      not_eligible: section(l.filter((r) => !r.invoice && r.status === 'NOT_ELIGIBLE'), () => '0'),
    };
  },

  /* §13.12 */
  async charts(f: DashboardFilter) {
    const l = await ledger(f);
    const inv = invoiced(l);
    const month = (d: string) => d.slice(0, 7);
    const ids = inv.map((r) => r.invoice!.id);
    const payments = ids.length
      ? await rows<{ payment_date: string; amount: string }>(
          `SELECT p.payment_date, p.amount::text FROM invoice_payments p
           WHERE p.invoice_id = ANY($1::uuid[]) AND p.entry_type = 'PAYMENT'
             AND NOT EXISTS (SELECT 1 FROM invoice_payments r WHERE r.reverses_payment_id = p.id)`,
          [ids],
        )
      : [];
    const inRange = payments.filter((p) => (!f.from || p.payment_date >= f.from) && (!f.to || p.payment_date <= f.to));
    const now = today();
    const overdue = inv.filter((r) => r.invoice!.payment_status === 'OVERDUE');
    const ageOf = (due: string) => Math.round((Date.parse(now) - Date.parse(due)) / 86_400_000);
    const AGES = [
      { label: '1–30 days', max: 30 },
      { label: '31–60 days', max: 60 },
      { label: '61–90 days', max: 90 },
      { label: 'Over 90 days', max: Infinity },
    ];
    return {
      program_wise: [...groupBy(l, (r) => r.program_id).values()].map((g) => ({ program_id: g[0]!.program_id, program_name: g[0]!.program_name, ...money3(g) })),
      course_outstanding: [...groupBy(l, (r) => r.course_id).values()].map((g) => ({
        course_id: g[0]!.course_id, course_name: g[0]!.course_name, program_name: g[0]!.program_name, outstanding: money3(g).outstanding,
      })),
      centre_wise: [...groupBy(l, (r) => r.centre_id ?? '').values()]
        .map((g) => ({ centre_id: g[0]!.centre_id, centre_name: g[0]!.centre_name, district_name: g[0]!.district_name, ...money3(g) }))
        .sort((a, b) => byCentre(a, b)),
      annexure_wise: [...groupBy(l, (r) => r.annexure_type_id).values()].map((g) => ({ annexure_code: g[0]!.annexure_code, annexure_name: g[0]!.annexure_name, ...money3(g) })),
      milestone_collection: [...groupBy(l, (r) => `${r.annexure_code}:${r.code}`).values()].map((g) => ({
        annexure_code: g[0]!.annexure_code, milestone_code: g[0]!.code, milestone_name: g[0]!.name, ...money3(g),
      })),
      monthly_invoices: [...groupBy(inv, (r) => month(r.invoice!.invoice_date)).entries()].sort().map(([m, g]) => ({ month: m, count: g.length, amount: total(g, (r) => r.invoice!.total) })),
      monthly_collection: [...groupBy(inRange, (p) => month(p.payment_date)).entries()].sort().map(([m, g]) => ({ month: m, received: total(g, (p) => p.amount) })),
      upcoming: { next_7_days: receivablesOf(l, 7).totals, next_30_days: receivablesOf(l, 30).totals },
      overdue_summary: AGES.map((a, i) => {
        const g = overdue.filter((r) => {
          const age = ageOf(r.invoice!.due_date);
          return age > (i ? AGES[i - 1]!.max : 0) && age <= a.max;
        });
        return { age: a.label, count: g.length, amount: total(g, (r) => r.invoice!.outstanding) };
      }),
    };
  },

  /* The invoicing dashboard (PRD §3.4): what needs doing now, for the invoicing team. */
  async invoicing(f: DashboardFilter) {
    const l = await ledger(f);
    const counts: Record<string, number> = {};
    for (const r of l) counts[r.status] = (counts[r.status] ?? 0) + 1;
    const due = l
      .filter((r) => !r.invoice && r.status === 'DUE')
      .sort((a, b) => ((a.expected_date ?? '') < (b.expected_date ?? '') ? -1 : 1))
      .slice(0, 50)
      .map(milestoneLine);
    const overdue = invoiced(l).filter((r) => r.invoice!.payment_status === 'OVERDUE');
    return {
      status_counts: counts,
      ...money3(l),
      overdue_amount: total(overdue, (r) => r.invoice!.outstanding),
      due_for_generation: due,
      upcoming: receivablesOf(l, (await getSettings()).upcoming_window_days).rows.filter((x) => x.category === 'EXPECTED_NOT_INVOICED').slice(0, 50),
    };
  },
};
