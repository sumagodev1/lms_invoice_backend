import { env } from '../../config/env';
import { rows } from '../../db/database';
import { MILESTONE_STATUSES } from '../../domain/milestones/types';
import { daysBetween, today } from '../../lib/dates';
import { batchText } from '../../lib/format';
import { dec } from '../../lib/money';
import {
  byCentre,
  distinctBatches,
  groupBy,
  invoiced,
  ledger,
  receivablesOf,
  studentQuantity,
  total,
  type DashboardFilter,
  type LedgerRow,
  type PaymentStatus,
} from '../dashboard/dashboard.service';
import { PAYMENT_COLUMNS, PAYMENT_FROM } from '../payments/payments.query';
import { getSettings } from '../settings/settings';
import type { ReportColumn, ReportDefinition, ReportFilter, ReportRow } from './report.types';

/*
 * The sixteen reports of PRD §15, and one by centre. The invoice, outstanding, overdue and receivable reports are built from the dashboard's ledger
 * (one row per batch milestone), so a report and the dashboard give the same figures for the same filters. Payments, GST,
 * quantity changes and POs are read from their own records. Nothing here writes.
 */
const c = {
  program: { key: 'program_name', label: 'Program', type: 'text', weight: 13 },
  course: { key: 'course_name', label: 'Course', type: 'text', weight: 13 },
  batch: { key: 'batch_name', label: 'Batch', type: 'text', weight: 11 },
  centre: { key: 'centre_name', label: 'Centre', type: 'text', weight: 11 },
  annexure: { key: 'annexure_name', label: 'Annexure', type: 'text', weight: 9 },
  milestone: { key: 'milestone', label: 'Milestone', type: 'text', weight: 14 },
  percentage: { key: 'percentage', label: 'Share %', type: 'percent' },
  quantity: { key: 'quantity', label: 'Student Qty', type: 'int' },
  batches: { key: 'batches', label: 'Batches', type: 'int', total: true },
  students: { key: 'student_quantity', label: 'Student Qty', type: 'int', total: true },
  approved: { key: 'approved_quantity', label: 'Approved Qty', type: 'int' },
  invoices: { key: 'invoices', label: 'Invoices', type: 'int', total: true },
  invoiceNo: { key: 'invoice_number', label: 'Invoice No.', type: 'text', weight: 14 },
  invoiceDate: { key: 'invoice_date', label: 'Invoice Date', type: 'date' },
  dueDate: { key: 'due_date', label: 'Due Date', type: 'date' },
  taxable: { key: 'taxable_amount', label: 'Taxable Amount (₹)', type: 'money', total: true },
  gst: { key: 'gst_amount', label: 'GST (₹)', type: 'money', total: true },
  amount: { key: 'invoice_amount', label: 'Invoice Amount (₹)', type: 'money', total: true },
  received: { key: 'received', label: 'Received (₹)', type: 'money', total: true },
  outstanding: { key: 'outstanding', label: 'Outstanding (₹)', type: 'money', total: true },
  status: { key: 'status', label: 'Status', type: 'code' },
} satisfies Record<string, ReportColumn>;

const PAYMENT_STATUSES: readonly PaymentStatus[] = ['PAYMENT_PENDING', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'];
const LEDGER_DATE = 'Invoice date (expected date when not invoiced)';

const toLedger = ({ status, ...f }: ReportFilter): DashboardFilter => ({ ...f, payment_status: status as PaymentStatus | undefined });
const milestoneName = (code: string, name: string) => `${code} – ${name}`;

const place = (r: LedgerRow) => ({ program_name: r.program_name, course_name: r.course_name, batch_name: batchText({ external_code: r.external_code, name: r.batch_name }), centre_name: r.centre_name, annexure_name: r.annexure_name });
const milestoneOf = (r: LedgerRow) => ({ ...place(r), milestone: milestoneName(r.code, r.name) });

const amounts = (l: LedgerRow[]) => {
  const inv = invoiced(l);
  return {
    invoices: inv.length,
    taxable_amount: total(inv, (r) => r.invoice!.taxable),
    gst_amount: total(inv, (r) => r.invoice!.gst),
    invoice_amount: total(inv, (r) => r.invoice!.total),
    received: total(inv, (r) => r.invoice!.received),
    outstanding: total(inv, (r) => r.invoice!.outstanding),
  };
};
const AMOUNTS: ReportColumn[] = [c.invoices, c.taxable, c.gst, c.amount, c.received, c.outstanding];

const invoiceRow = (r: LedgerRow): ReportRow => ({
  invoice_number: r.invoice!.invoice_number,
  invoice_date: r.invoice!.invoice_date,
  due_date: r.invoice!.due_date,
  ...milestoneOf(r),
  invoice_amount: r.invoice!.total,
  received: r.invoice!.received,
  outstanding: r.invoice!.outstanding,
  status: r.invoice!.payment_status,
});
const INVOICE_LINE: ReportColumn[] = [
  c.invoiceNo, c.invoiceDate, c.dueDate, c.program, c.course, c.batch, c.centre, c.annexure, c.milestone, c.amount, c.received, c.outstanding,
];

/* The WHERE of the reports read straight from their tables: the filter field → its SQL expression on that query. */
function conditions(
  f: ReportFilter,
  on: { program: string; course: string; centre: string; batch: string; annexure: string; date: string; milestone?: string; status?: string },
  start: string[] = [],
) {
  const where = [...start];
  const params: unknown[] = [];
  const add = (expression: string | undefined, operator: string, value: string | undefined, cast = '') => {
    if (!expression || !value) return;
    params.push(value);
    where.push(`${expression} ${operator} $${params.length}${cast}`);
  };
  add(on.program, '=', f.program_id);
  add(on.course, '=', f.course_id);
  add(on.centre, '=', f.centre_id);
  add(on.batch, '=', f.batch_id);
  add(on.annexure, '=', f.annexure_type_id);
  add(on.milestone, '=', f.milestone_code);
  add(on.status, '=', f.status);
  add(on.date, '>=', f.from, '::date');
  add(on.date, '<=', f.to, '::date');
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}
const ON_BATCH = { program: 'b.program_id', course: 'b.course_id', centre: 'b.centre_id', batch: 'b.id', annexure: 'b.annexure_type_id' };

/* A time as text, and its calendar date, in the app's time zone (from the server's configuration, never from a request). */
const zone = `'${env.APP_TIMEZONE.replace(/'/g, "''")}'`;
const localTime = (column: string) => `to_char(${column} AT TIME ZONE ${zone}, 'YYYY-MM-DD HH24:MI')`;
const localDate = (column: string) => `(${column} AT TIME ZONE ${zone})::date`;

interface PaymentRecord {
  transaction_number: string;
  payment_date: string;
  entry_type: 'PAYMENT' | 'REVERSAL';
  status: string;
  invoice_number: string;
  program_name: string;
  course_name: string;
  batch_name: string;
  external_code: string | null;
  centre_name: string | null;
  annexure_name: string;
  milestone_code: string;
  milestone_name: string;
  amount: string;
  previous_outstanding: string;
  new_outstanding: string;
  payment_mode: string | null;
  transaction_reference: string | null;
  reason: string | null;
  added_by_name: string;
  added_local: string;
}
function payments(f: ReportFilter, order: string) {
  const w = conditions(f, {
    program: 'x.program_id', course: 'x.course_id', centre: 'x.centre_id', batch: 'x.batch_id', annexure: 'x.annexure_type_id', milestone: 'x.milestone_code',
    status: 'x.status', date: 'x.payment_date',
  });
  return rows<PaymentRecord>(
    `SELECT x.*, ${localTime('x.added_at')} AS added_local FROM (SELECT ${PAYMENT_COLUMNS} ${PAYMENT_FROM}) x ${w.sql} ORDER BY ${order}`,
    w.params,
  );
}

const DEFINITIONS: ReportDefinition[] = [
  {
    key: 'batch-wise-invoices',
    title: 'Batch-wise Invoice Report',
    date: LEDGER_DATE,
    milestone: true,
    statuses: PAYMENT_STATUSES,
    columns: [c.program, c.course, c.batch, c.centre, c.annexure, c.students, c.approved, ...AMOUNTS],
    run: async (f) => ({
      rows: [...groupBy(await ledger(toLedger(f)), (r) => r.batch_id).values()].map((g) => ({
        ...place(g[0]!),
        student_quantity: g[0]!.batch_quantity,
        approved_quantity: g[0]!.approved_quantity,
        ...amounts(g),
      })),
    }),
  },
  {
    key: 'program-wise-invoices',
    title: 'Program-wise Invoice Report',
    date: LEDGER_DATE,
    milestone: true,
    statuses: PAYMENT_STATUSES,
    columns: [c.program, { key: 'courses', label: 'Courses', type: 'int', total: true }, c.batches, c.students, ...AMOUNTS],
    run: async (f) => ({
      rows: [...groupBy(await ledger(toLedger(f)), (r) => r.program_id).values()].map((g) => ({
        program_name: g[0]!.program_name,
        courses: new Set(g.map((r) => r.course_id)).size,
        batches: distinctBatches(g).length,
        student_quantity: studentQuantity(g),
        ...amounts(g),
      })),
    }),
  },
  {
    key: 'course-wise-invoices',
    title: 'Course-wise Invoice Report',
    date: LEDGER_DATE,
    milestone: true,
    statuses: PAYMENT_STATUSES,
    columns: [c.program, c.course, c.batches, c.students, ...AMOUNTS],
    run: async (f) => ({
      rows: [...groupBy(await ledger(toLedger(f)), (r) => r.course_id).values()].map((g) => ({
        program_name: g[0]!.program_name,
        course_name: g[0]!.course_name,
        batches: distinctBatches(g).length,
        student_quantity: studentQuantity(g),
        ...amounts(g),
      })),
    }),
  },
  {
    key: 'centre-wise-invoices',
    title: 'Centre-wise Invoice Report',
    date: LEDGER_DATE,
    milestone: true,
    byCentre: true,
    statuses: PAYMENT_STATUSES,
    columns: [c.centre, { key: 'district_name', label: 'District', type: 'text', weight: 11 }, { key: 'courses', label: 'Courses', type: 'int' }, c.batches, c.students, ...AMOUNTS],
    note: 'A course held at two centres is counted at both, so that column has no total.',
    run: async (f) => ({
      rows: [...groupBy(await ledger(toLedger(f)), (r) => r.centre_id ?? '').values()]
        .map((g) => ({ centre_name: g[0]!.centre_name, district_name: g[0]!.district_name, courses: new Set(g.map((r) => r.course_id)).size, batches: distinctBatches(g).length, student_quantity: studentQuantity(g), ...amounts(g) }))
        .sort((a, b) => byCentre(a, b))
        .map((r) => ({ ...r, centre_name: r.centre_name ?? 'Centre not known' })),
    }),
  },
  {
    key: 'student-quantity-wise-invoices',
    title: 'Student Quantity-wise Invoice Report',
    date: LEDGER_DATE,
    milestone: false,
    statuses: PAYMENT_STATUSES,
    /* The milestone columns are added from the batches shown: only those configured (PRD §13.6). */
    columns: [c.program, c.course, c.batch, c.centre, c.annexure, { ...c.students, label: 'Original Qty' }, c.approved, c.amount],
    note: 'A milestone quantity is the quantity invoiced, or to be invoiced while there is no invoice. A dash: the batch has no such milestone in this selection.',
    run: async (f) => {
      const l = await ledger(toLedger(f));
      const sequences = [...new Set(l.map((r) => r.sequence))].sort((a, b) => a - b);
      return {
        columns: [
          c.program, c.course, c.batch, c.centre, c.annexure, { ...c.students, label: 'Original Qty' }, c.approved,
          ...sequences.map((s): ReportColumn => ({ key: `m${s}_quantity`, label: `M${s} Qty`, type: 'int', total: true })),
          c.amount,
        ],
        rows: [...groupBy(l, (r) => r.batch_id).values()].map((g) => ({
          ...place(g[0]!),
          student_quantity: g[0]!.batch_quantity,
          approved_quantity: g[0]!.approved_quantity,
          ...Object.fromEntries(
            sequences.map((s) => {
              const m = g.find((r) => r.sequence === s);
              return [`m${s}_quantity`, m ? (m.invoice?.quantity ?? m.invoice_quantity) : null];
            }),
          ),
          invoice_amount: amounts(g).invoice_amount,
        })),
      };
    },
  },
  {
    key: 'annexure-wise-invoices',
    title: 'Annexure-wise Invoice Report',
    date: LEDGER_DATE,
    milestone: true,
    statuses: PAYMENT_STATUSES,
    columns: [c.annexure, c.batches, c.students, ...AMOUNTS],
    run: async (f) => ({
      rows: [...groupBy(await ledger(toLedger(f)), (r) => r.annexure_type_id).values()]
        .map((g) => ({ annexure_name: g[0]!.annexure_name, batches: distinctBatches(g).length, student_quantity: studentQuantity(g), ...amounts(g) }))
        .sort((a, b) => a.annexure_name.localeCompare(b.annexure_name)),
    }),
  },
  {
    key: 'milestone-wise-invoices',
    title: 'Milestone-wise Invoice Report',
    date: LEDGER_DATE,
    milestone: true,
    statuses: MILESTONE_STATUSES,
    columns: [
      c.program, c.course, c.batch, c.centre, c.annexure, c.milestone, c.percentage, c.quantity, c.dueDate, c.invoiceNo, c.amount, c.received, c.outstanding,
      { key: 'expected_amount', label: 'Expected, not invoiced (₹)', type: 'money', total: true }, c.status,
    ],
    note: 'A milestone has an invoice amount or an expected amount, never both. Not Eligible and cancelled milestones have neither.',
    run: async ({ status, ...f }) => ({
      rows: (await ledger(f))
        .filter((r) => !status || r.status === status)
        .map((r) => ({
          ...milestoneOf(r),
          percentage: r.percentage,
          quantity: r.invoice?.quantity ?? r.invoice_quantity,
          due_date: r.invoice?.due_date ?? r.expected_date,
          invoice_number: r.invoice?.invoice_number ?? null,
          invoice_amount: r.invoice?.total ?? null,
          received: r.invoice?.received ?? null,
          outstanding: r.invoice?.outstanding ?? null,
          expected_amount: r.expected?.total ?? null,
          status: r.status,
        })),
    }),
  },
  {
    key: 'payments-received',
    title: 'Payment Received Report',
    date: 'Payment date',
    milestone: true,
    statuses: [],
    columns: [
      { key: 'payment_date', label: 'Payment Date', type: 'date' }, { key: 'transaction_number', label: 'Transaction No.', type: 'text', weight: 14 },
      c.invoiceNo, c.program, c.course, c.batch, c.centre, c.annexure, c.milestone, { key: 'payment_mode', label: 'Mode', type: 'code' },
      { key: 'transaction_reference', label: 'Reference', type: 'text', weight: 12 }, { key: 'amount', label: 'Received (₹)', type: 'money', total: true },
    ],
    note: 'Payments that stand. Reversed payments are in the Payment Transaction History Report.',
    run: async (f) => ({
      rows: (await payments({ ...f, status: 'ACTIVE' }, 'x.payment_date, x.added_at, x.transaction_number')).map((p) => ({
        payment_date: p.payment_date,
        transaction_number: p.transaction_number,
        invoice_number: p.invoice_number,
        program_name: p.program_name,
        course_name: p.course_name,
        batch_name: batchText({ external_code: p.external_code, name: p.batch_name }),
        centre_name: p.centre_name,
        annexure_name: p.annexure_name,
        milestone: milestoneName(p.milestone_code, p.milestone_name),
        payment_mode: p.payment_mode,
        transaction_reference: p.transaction_reference,
        amount: p.amount,
      })),
    }),
  },
  {
    key: 'outstanding-payments',
    title: 'Outstanding Payment Report',
    date: 'Invoice date',
    milestone: true,
    statuses: ['PAYMENT_PENDING', 'PARTIALLY_PAID', 'OVERDUE'],
    columns: [...INVOICE_LINE, c.status],
    run: async (f) => ({ rows: invoiced(await ledger(toLedger(f))).filter((r) => dec(r.invoice!.outstanding).gt(0)).map(invoiceRow) }),
  },
  {
    key: 'upcoming-receivables',
    title: 'Upcoming Receivables Report',
    date: 'Expected due date, from today on',
    milestone: true,
    statuses: ['EXPECTED_NOT_INVOICED', 'INVOICED_PAYMENT_PENDING', 'PARTIALLY_PAID'],
    columns: [
      { key: 'due_date', label: 'Expected Due Date', type: 'date' }, c.program, c.course, c.batch, c.centre, c.annexure, c.milestone, c.quantity, c.taxable, c.gst,
      { key: 'total_amount', label: 'Total (₹)', type: 'money', total: true },
      { key: 'expected_payment', label: 'Expected Payment (₹)', type: 'money', total: true }, { ...c.status, weight: 12 },
    ],
    note: 'Each milestone is counted once. Overdue invoices and Not Eligible milestones are not receivables of the period.',
    run: async ({ from, to, status, ...f }) => {
      const now = today();
      const start = from && from > now ? from : now;
      const days = to ? daysBetween(now, to) : (await getSettings()).upcoming_window_days;
      /* A period that has already ended has nothing upcoming in it. */
      if (days < 0) return { rows: [], period: { from: from ?? to!, to: to! } };
      const r = receivablesOf(await ledger(f), days);
      return {
        period: { from: start, to: r.to },
        rows: r.rows
          .filter((x) => x.expected_due_date >= start && (!status || x.category === status))
          .map((x) => ({
            due_date: x.expected_due_date,
            program_name: x.program_name,
            course_name: x.course_name,
            batch_name: batchText({ external_code: x.external_code, name: x.batch_name }),
            centre_name: x.centre_name,
            annexure_name: x.annexure_name,
            milestone: milestoneName(x.milestone_code, x.milestone_name),
            quantity: x.expected_student_quantity,
            taxable_amount: x.expected_invoice_amount,
            gst_amount: x.gst,
            total_amount: x.expected_total_amount,
            expected_payment: x.expected_payment_amount,
            status: x.category,
          })),
      };
    },
  },
  {
    key: 'overdue-payments',
    title: 'Overdue Payment Report',
    date: 'Invoice date',
    milestone: true,
    statuses: [],
    columns: [...INVOICE_LINE, { key: 'days_overdue', label: 'Days Overdue', type: 'int' }],
    run: async (f) => {
      const now = today();
      return {
        rows: (await ledger({ ...f, payment_status: 'OVERDUE' }))
          .map((r): ReportRow => ({ ...invoiceRow(r), days_overdue: daysBetween(r.invoice!.due_date, now) }))
          .sort((a, b) => Number(b.days_overdue) - Number(a.days_overdue)),
      };
    },
  },
  {
    key: 'monthly-collection',
    title: 'Monthly Collection Report',
    date: 'Payment date',
    milestone: true,
    statuses: [],
    columns: [
      { key: 'month', label: 'Month', type: 'month' }, { key: 'payments', label: 'Payments', type: 'int', total: true },
      { key: 'invoices', label: 'Invoices Paid Against', type: 'int' }, { key: 'received', label: 'Received (₹)', type: 'money', total: true },
    ],
    note: 'Payments that stand, in the month of their payment date. An invoice paid in two months appears in both, so that column has no total.',
    run: async (f) => ({
      rows: [...groupBy(await payments({ ...f, status: 'ACTIVE' }, 'x.payment_date'), (p) => p.payment_date.slice(0, 7)).entries()].map(([month, g]) => ({
        month,
        payments: g.length,
        invoices: new Set(g.map((p) => p.invoice_number)).size,
        received: total(g, (p) => p.amount),
      })),
    }),
  },
  {
    key: 'gst-summary',
    title: 'GST Summary Report',
    date: 'Invoice date',
    milestone: true,
    statuses: [],
    columns: [
      { key: 'month', label: 'Invoice Month', type: 'month' }, { key: 'supply_type', label: 'GST Type', type: 'code' },
      { key: 'gst_rate', label: 'GST Rate %', type: 'percent' }, c.invoices, c.taxable,
      { key: 'cgst_amount', label: 'CGST (₹)', type: 'money', total: true }, { key: 'sgst_amount', label: 'SGST (₹)', type: 'money', total: true },
      { key: 'igst_amount', label: 'IGST (₹)', type: 'money', total: true }, { ...c.gst, label: 'Total GST (₹)' }, c.amount,
    ],
    note: 'Issued invoices, by the month of their invoice date. Cancelled invoices are not included.',
    run: async (f) => {
      const w = conditions(f, { ...ON_BATCH, annexure: 'i.annexure_type_id', milestone: 'i.milestone_code', date: 'i.invoice_date' }, ["i.status = 'ISSUED'"]);
      return {
        rows: await rows<ReportRow>(
          `SELECT to_char(i.invoice_date, 'YYYY-MM') AS month, i.supply_type, (i.cgst_rate + i.sgst_rate + i.igst_rate)::text AS gst_rate,
                  count(*)::int AS invoices, sum(i.taxable_amount)::text AS taxable_amount, sum(i.cgst_amount)::text AS cgst_amount,
                  sum(i.sgst_amount)::text AS sgst_amount, sum(i.igst_amount)::text AS igst_amount, sum(i.gst_amount)::text AS gst_amount,
                  sum(i.total_amount)::text AS invoice_amount
           FROM invoices i JOIN batches b ON b.id = i.batch_id ${w.sql}
           GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
          w.params,
        ),
      };
    },
  },
  {
    key: 'quantity-modifications',
    title: 'Invoice Quantity Modification Report',
    date: 'Date of the change',
    milestone: true,
    statuses: [],
    columns: [
      { key: 'changed_at', label: 'Changed At', type: 'datetime' }, c.program, c.course, c.batch, c.centre, c.annexure, c.milestone,
      { key: 'previous_quantity', label: 'Previous Qty', type: 'int' }, { key: 'new_quantity', label: 'New Qty', type: 'int' },
      { key: 'previous_total', label: 'Previous Amount (₹)', type: 'money' }, { key: 'new_total', label: 'New Amount (₹)', type: 'money' },
      { key: 'difference', label: 'Difference (₹)', type: 'money', total: true }, { key: 'above_limit', label: 'Above Limit', type: 'text', weight: 6 },
      { key: 'reason', label: 'Reason', type: 'text', weight: 18 }, { key: 'changed_by', label: 'Changed By', type: 'text', weight: 10 },
    ],
    run: async (f) => {
      const w = conditions(f, { ...ON_BATCH, milestone: 'm.code', date: localDate('q.changed_at') });
      return {
        rows: await rows<ReportRow>(
          `SELECT ${localTime('q.changed_at')} AS changed_at, p.name AS program_name, c.name AS course_name, concat_ws(' · ', b.external_code, b.name) AS batch_name, ce.name AS centre_name, a.name AS annexure_name,
                  m.code || ' – ' || m.name AS milestone, q.previous_quantity, q.new_quantity, q.previous_total::text, q.new_total::text,
                  (q.new_total - q.previous_total)::text AS difference, CASE WHEN q.exceeds_limit THEN 'Yes' ELSE 'No' END AS above_limit,
                  q.reason, coalesce(u.name, 'System') AS changed_by
           FROM milestone_quantity_changes q
           JOIN batch_milestones m ON m.id = q.milestone_id
           JOIN batches b ON b.id = q.batch_id
           JOIN programs p ON p.id = b.program_id
           JOIN courses c ON c.id = b.course_id
           JOIN annexure_types a ON a.id = b.annexure_type_id
           LEFT JOIN centres ce ON ce.id = b.centre_id
           LEFT JOIN users u ON u.id = q.changed_by
           ${w.sql} ORDER BY q.changed_at DESC, q.id DESC`,
          w.params,
        ),
      };
    },
  },
  {
    key: 'payment-transactions',
    title: 'Payment Transaction History Report',
    date: 'Payment date (for a reversal, the day it was recorded)',
    milestone: true,
    statuses: ['ACTIVE', 'REVERSED', 'REVERSAL'],
    columns: [
      { key: 'transaction_number', label: 'Transaction No.', type: 'text', weight: 14 }, { key: 'payment_date', label: 'Date', type: 'date' },
      { ...c.status, weight: 8 }, c.invoiceNo, c.batch, c.centre, c.milestone, { key: 'amount', label: 'Amount (₹)', type: 'money', total: true },
      { key: 'previous_outstanding', label: 'Outstanding Before (₹)', type: 'money' }, { key: 'new_outstanding', label: 'Outstanding After (₹)', type: 'money' },
      { key: 'payment_mode', label: 'Mode', type: 'code' }, { key: 'transaction_reference', label: 'Reference', type: 'text', weight: 11 },
      { key: 'reason', label: 'Reason', type: 'text', weight: 14 }, { key: 'added_by', label: 'Added By', type: 'text', weight: 10 },
      { key: 'added_at', label: 'Added At', type: 'datetime' },
    ],
    note: 'Every transaction as recorded. A reversal is a negative amount, so the total is what was received net of reversals.',
    run: async (f) => ({
      rows: (await payments(f, 'x.added_at DESC, x.transaction_number DESC')).map((p) => ({
        transaction_number: p.transaction_number,
        payment_date: p.payment_date,
        status: p.status,
        invoice_number: p.invoice_number,
        batch_name: batchText({ external_code: p.external_code, name: p.batch_name }),
        centre_name: p.centre_name,
        milestone: milestoneName(p.milestone_code, p.milestone_name),
        amount: p.entry_type === 'REVERSAL' ? dec(p.amount).negated().toFixed(2) : p.amount,
        previous_outstanding: p.previous_outstanding,
        new_outstanding: p.new_outstanding,
        payment_mode: p.payment_mode,
        transaction_reference: p.transaction_reference,
        reason: p.reason,
        added_by: p.added_by_name,
        added_at: p.added_local,
      })),
    }),
  },
  {
    key: 'po-generation',
    title: 'PO Generation Report',
    date: 'PO date',
    milestone: false,
    statuses: ['ISSUED', 'CANCELLED'],
    columns: [
      { key: 'po_number', label: 'PO No.', type: 'text', weight: 14 }, { key: 'po_date', label: 'PO Date', type: 'date' }, c.program, c.course, c.batch, c.centre,
      c.annexure, { key: 'template', label: 'Template', type: 'text', weight: 11 }, { key: 'quantity', label: 'Quantity', type: 'int' }, c.taxable, c.gst,
      { key: 'total_amount', label: 'PO Amount (₹)', type: 'money', total: true }, { ...c.status, weight: 8 },
      { key: 'generated_by', label: 'Generated By', type: 'text', weight: 10 }, { key: 'cancel_reason', label: 'Cancel Reason', type: 'text', weight: 12 },
    ],
    notCounted: { when: (r) => r.status === 'CANCELLED', note: 'Cancelled POs are listed but not added to the totals.' },
    run: async (f) => {
      const w = conditions(f, { ...ON_BATCH, status: 'po.status', date: 'po.po_date' });
      return {
        rows: await rows<ReportRow>(
          `SELECT po.po_number, po.po_date, p.name AS program_name, c.name AS course_name, concat_ws(' · ', b.external_code, b.name) AS batch_name, ce.name AS centre_name, a.name AS annexure_name,
                  t.name || ' v' || po.template_version AS template, po.quantity, po.taxable_amount::text, po.gst_amount::text, po.total_amount::text,
                  po.status, u.name AS generated_by, po.cancel_reason
           FROM purchase_orders po
           JOIN batches b ON b.id = po.batch_id
           JOIN programs p ON p.id = b.program_id
           JOIN courses c ON c.id = b.course_id
           JOIN annexure_types a ON a.id = b.annexure_type_id
           JOIN po_templates t ON t.id = po.template_id
           LEFT JOIN centres ce ON ce.id = b.centre_id
           LEFT JOIN users u ON u.id = po.created_by
           ${w.sql} ORDER BY po.po_date DESC, po.created_at DESC`,
          w.params,
        ),
      };
    },
  },
  {
    key: 'not-eligible-milestones',
    title: 'Not Eligible Milestone Report',
    date: 'Date marked Not Eligible',
    milestone: true,
    statuses: [],
    columns: [
      c.program, c.course, c.batch, c.centre, c.annexure, c.milestone, c.percentage, c.quantity, { key: 'expected_date', label: 'Expected Date', type: 'date' },
      { key: 'reason', label: 'Reason', type: 'text', weight: 22 }, { key: 'marked_by', label: 'Marked By', type: 'text', weight: 10 },
      { key: 'marked_at', label: 'Marked At', type: 'datetime' },
    ],
    note: 'Not payable, and never counted as a receivable.',
    run: async (f) => {
      const w = conditions(f, { ...ON_BATCH, milestone: 'm.code', date: localDate('m.not_eligible_at') }, ["m.status = 'NOT_ELIGIBLE'", 'b.deleted_at IS NULL']);
      return {
        rows: await rows<ReportRow>(
          `SELECT p.name AS program_name, c.name AS course_name, concat_ws(' · ', b.external_code, b.name) AS batch_name, ce.name AS centre_name, a.name AS annexure_name, m.code || ' – ' || m.name AS milestone,
                  m.percentage::text, m.invoice_quantity AS quantity, m.expected_date, m.not_eligible_reason AS reason,
                  coalesce(u.name, 'System') AS marked_by, ${localTime('m.not_eligible_at')} AS marked_at
           FROM batch_milestones m
           JOIN batches b ON b.id = m.batch_id
           JOIN programs p ON p.id = b.program_id
           JOIN courses c ON c.id = b.course_id
           JOIN annexure_types a ON a.id = b.annexure_type_id
           LEFT JOIN centres ce ON ce.id = b.centre_id
           LEFT JOIN users u ON u.id = m.not_eligible_by
           ${w.sql} ORDER BY lower(p.name), lower(c.name), lower(b.name), m.sequence`,
          w.params,
        ),
      };
    },
  },
];

export const REPORTS: ReadonlyMap<string, ReportDefinition> = new Map(DEFINITIONS.map((r) => [r.key, r]));
export const REPORT_KEYS = DEFINITIONS.map((r) => r.key) as [string, ...string[]];
