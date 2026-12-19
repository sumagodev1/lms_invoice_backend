/*
 * A financial report (PRD §15): its columns, the filters it takes and its rows. The screen, the Excel file and the PDF are all
 * drawn from the same definition and rows, so they cannot disagree.
 */
export type ColumnType = 'text' | 'code' | 'date' | 'datetime' | 'month' | 'int' | 'percent' | 'money';

export interface ReportColumn {
  key: string;
  label: string;
  type: ColumnType;
  /* Summed in the total row. */
  total?: boolean;
  /* Share of the width in the PDF (default by type). */
  weight?: number;
}

/* Amounts and percentages are decimal text ("168000.00"), dates YYYY-MM-DD, months YYYY-MM, times YYYY-MM-DD HH:mm (app's time zone). */
export type ReportRow = Record<string, string | number | null>;

export interface ReportFilter {
  from?: string;
  to?: string;
  program_id?: string;
  course_id?: string;
  centre_id?: string;
  batch_id?: string;
  annexure_type_id?: string;
  milestone_code?: string;
  status?: string;
}

export interface ReportResult {
  rows: ReportRow[];
  /* When the columns depend on the rows (the configured milestones). */
  columns?: ReportColumn[];
  /* The period really covered, when it is not simply the filter (receivables start today). */
  period?: { from: string; to: string };
}

export interface ReportDefinition {
  key: string;
  title: string;
  /* What the date range applies to. */
  date: string;
  /* Whether the report can be narrowed to one milestone. */
  milestone: boolean;
  /* Its rows are the centres, so that column always stays. */
  byCentre?: boolean;
  /* The values of the status filter; empty when it takes none. */
  statuses: readonly string[];
  columns: ReportColumn[];
  /* Rows left out of the totals, and the sentence that says so. */
  notCounted?: { when: (r: ReportRow) => boolean; note: string };
  note?: string;
  run(f: ReportFilter): Promise<ReportResult>;
}

/* A report ready to be shown or written to a file. */
export interface RenderedReport {
  key: string;
  title: string;
  columns: ReportColumn[];
  rows: ReportRow[];
  totals: ReportRow;
  /* Label and value, as printed above the table. */
  filters: [string, string][];
  notes: string[];
}

/* PARTIALLY_PAID → Partially Paid. */
const LABELS: Record<string, string> = {
  INTRA_STATE: 'CGST + SGST',
  INTER_STATE: 'IGST',
  NO_GST: 'No GST',
  EXPECTED_NOT_INVOICED: 'Expected, not invoiced',
  INVOICED_PAYMENT_PENDING: 'Invoiced, payment pending',
  NEFT: 'NEFT',
  RTGS: 'RTGS',
  IMPS: 'IMPS',
  UPI: 'UPI',
};
export const codeLabel = (code: string): string =>
  LABELS[code] ??
  code
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const monthLabel = (m: string): string => `${MONTHS[Number(m.slice(5, 7)) - 1] ?? m.slice(5, 7)} ${m.slice(0, 4)}`;
