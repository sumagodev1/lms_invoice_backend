import { one } from '../../db/database';
import { renderReportWorkbook, XLSX_MIME } from '../../excel/report';
import { AppError, type FieldError } from '../../http/errors';
import { pageMeta } from '../../http/respond';
import { today } from '../../lib/dates';
import { displayDate } from '../../lib/format';
import { dec, money, sum } from '../../lib/money';
import { PDF_MIME } from '../../pdf/kit';
import { renderReportPdf } from '../../pdf/report';
import { REPORTS } from './report.definitions';
import { codeLabel, type RenderedReport, type ReportDefinition, type ReportFilter, type ReportRow } from './report.types';

/*
 * Financial reports (PRD §15): run a report for its filters, search in its rows, add up its totals, and write it to Excel or PDF.
 * A filter a report cannot apply is refused, never ignored: an ignored filter would give a figure that looks filtered and is not.
 * Read-only.
 */
export interface ReportQuery extends ReportFilter {
  search?: string;
}

/* A file is made in memory; above this many rows it is refused with what to do, never cut short. */
export const EXPORT_LIMIT = { xlsx: 20_000, pdf: 2_000 } as const;
export type ExportFormat = keyof typeof EXPORT_LIMIT;

const definition = (key: string): ReportDefinition => {
  const d = REPORTS.get(key);
  if (!d) throw AppError.notFound('Report not found');
  return d;
};

function check(d: ReportDefinition, q: ReportQuery): void {
  const errors: FieldError[] = [];
  if (q.from && q.to && q.from > q.to) errors.push({ field: 'query.to', message: 'To must not be before From' });
  if (q.milestone_code && !d.milestone) errors.push({ field: 'query.milestone_code', message: `The ${d.title} has no milestone filter` });
  if (q.status && !d.statuses.includes(q.status))
    errors.push({
      field: 'query.status',
      message: d.statuses.length ? `Status must be one of ${d.statuses.join(', ')}` : `The ${d.title} has no status filter`,
    });
  if (errors.length) throw AppError.validation(errors);
}

const nameOf = async (sql: string, id: string) => (await one<{ name: string }>(sql, [id]))?.name ?? 'Not found';

/* The filters in words, as printed on the screen and at the top of each file. */
async function describe(d: ReportDefinition, q: ReportQuery, period?: { from: string; to: string }): Promise<[string, string][]> {
  const out: [string, string][] = [['As on', displayDate(today())]];
  const from = period?.from ?? q.from;
  const to = period?.to ?? q.to;
  if (from || to) out.push([d.date, from && to ? `${displayDate(from)} to ${displayDate(to)}` : from ? `from ${displayDate(from)}` : `up to ${displayDate(to)}`]);
  if (q.program_id) out.push(['Program', await nameOf('SELECT name FROM programs WHERE id = $1', q.program_id)]);
  if (q.course_id) out.push(['Course', await nameOf('SELECT name FROM courses WHERE id = $1', q.course_id)]);
  if (q.centre_id) out.push(['Centre', await nameOf('SELECT name FROM centres WHERE id = $1', q.centre_id)]);
  if (q.batch_id) out.push(['Batch', await nameOf('SELECT name FROM batches WHERE id = $1', q.batch_id)]);
  if (q.annexure_type_id) out.push(['Annexure', await nameOf('SELECT name FROM annexure_types WHERE id = $1', q.annexure_type_id)]);
  if (q.milestone_code) out.push(['Milestone', q.milestone_code]);
  if (q.status) out.push(['Status', codeLabel(q.status)]);
  if (q.search) out.push(['Search', q.search]);
  return out;
}

async function render(key: string, q: ReportQuery): Promise<RenderedReport> {
  const d = definition(key);
  check(d, q);
  const { search, ...f } = q;
  const result = await d.run(f);
  /* The centre only where a batch of the report has one. */
  const columns = (result.columns ?? d.columns).filter((c) => c.key !== 'centre_name' || d.byCentre || result.rows.some((r) => r.centre_name));
  const words = search?.toLowerCase();
  const textColumns = columns.filter((c) => c.type === 'text');
  const rows = words ? result.rows.filter((r) => textColumns.some((c) => String(r[c.key] ?? '').toLowerCase().includes(words))) : result.rows;
  const counted = d.notCounted ? rows.filter((r) => !d.notCounted!.when(r)) : rows;
  const totals: ReportRow = {};
  for (const c of columns) {
    if (!c.total) continue;
    const added = sum(counted.map((r) => r[c.key] ?? 0));
    totals[c.key] = c.type === 'money' ? money(added) : dec(added).toNumber();
  }
  return {
    key: d.key,
    title: d.title,
    columns,
    rows,
    totals,
    filters: await describe(d, q, result.period),
    notes: [d.note, d.notCounted?.note].filter((n): n is string => !!n),
  };
}

export const reportsService = {
  list: () =>
    [...REPORTS.values()].map((d) => ({
      key: d.key,
      title: d.title,
      date_filter: d.date,
      milestone_filter: d.milestone,
      statuses: d.statuses.map((value) => ({ value, label: codeLabel(value) })),
      notes: [d.note, d.notCounted?.note].filter((n): n is string => !!n),
    })),

  async view(key: string, q: ReportQuery, p: { page: number; limit: number }) {
    const r = await render(key, q);
    return {
      data: r.rows.slice((p.page - 1) * p.limit, p.page * p.limit),
      /* The totals are of every row of the report, not only of this page. */
      meta: {
        ...pageMeta(p.page, p.limit, r.rows.length),
        title: r.title,
        columns: r.columns.map(({ key: k, label, type }) => ({ key: k, label, type })),
        totals: r.totals,
        filters: r.filters.map(([label, value]) => ({ label, value })),
        notes: r.notes,
      },
    };
  },

  async export(key: string, q: ReportQuery, format: ExportFormat) {
    const r = await render(key, q);
    if (r.rows.length > EXPORT_LIMIT[format])
      throw AppError.validation([
        {
          field: 'query.format',
          message: `This report has ${r.rows.length} rows; ${format === 'pdf' ? 'a PDF' : 'an Excel file'} takes at most ${EXPORT_LIMIT[format]}. Narrow the filters${format === 'pdf' ? ' or export to Excel' : ''}.`,
        },
      ]);
    const bytes = format === 'xlsx' ? await renderReportWorkbook(r) : await renderReportPdf(r);
    return { bytes, mime_type: format === 'xlsx' ? XLSX_MIME : PDF_MIME, file_name: `${r.key}-${today()}.${format}` };
  },
};
