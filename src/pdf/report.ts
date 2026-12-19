import { displayDate, inr } from '../lib/format';
import { codeLabel, monthLabel, type RenderedReport, type ReportColumn, type ReportRow } from '../modules/reports/report.types';
import { footers, INK, left, openDoc, paragraph, table, width } from './kit';

/* A report as a PDF (PRD §15): A4 landscape, the title and filters, the table with its heading on every page, and the total row. */
const WEIGHT: Record<ReportColumn['type'], number> = { text: 12, code: 10, date: 8.5, datetime: 9, month: 9, int: 6.5, percent: 6.5, money: 11 };
const NUMERIC = new Set<ReportColumn['type']>(['int', 'percent', 'money']);
const WHOLE = new Set<ReportColumn['type']>(['date', 'datetime', 'month', 'int', 'percent']);

function show(column: ReportColumn, value: ReportRow[string] | undefined): string {
  if (value === null || value === undefined || value === '') return '-';
  const text = String(value);
  switch (column.type) {
    case 'money':
      return inr(text);
    case 'date':
      return displayDate(text);
    case 'datetime':
      return `${displayDate(text.slice(0, 10))} ${text.slice(11, 16)}`;
    case 'month':
      return monthLabel(text);
    case 'code':
      return codeLabel(text);
    default:
      return text;
  }
}

export function renderReportPdf(r: RenderedReport): Promise<Buffer> {
  const { doc, done } = openDoc({ title: r.title, layout: 'landscape' });
  doc.font('B').fontSize(14).fillColor(INK).text(r.title, left(doc), doc.y, { width: width(doc) });
  doc.moveDown(0.2);
  paragraph(doc, r.filters.map(([label, value]) => `${label}: ${value}`).join('   |   '), 8);
  for (const note of r.notes) paragraph(doc, note, 7.5);
  doc.moveDown(0.6);

  const size = r.columns.length > 12 ? 6.5 : r.columns.length > 9 ? 7 : 8;
  const body = r.rows.map((row) => r.columns.map((c) => show(c, row[c.key])));
  const bold: number[] = [];
  if (r.rows.length && r.columns.some((c) => c.total)) {
    bold.push(body.length);
    body.push(r.columns.map((c, i) => (c.total ? show(c, r.totals[c.key]) : i === 0 ? 'TOTAL' : '')));
  }
  table(
    doc,
    r.columns.map((c) => ({ label: c.label, weight: c.weight ?? WEIGHT[c.type], align: NUMERIC.has(c.type) ? ('right' as const) : ('left' as const), whole: WHOLE.has(c.type) })),
    body,
    { bold, size },
  );
  if (!r.rows.length) {
    doc.moveDown(0.5);
    paragraph(doc, 'No records for these filters.', 9);
  }
  footers(doc, 'SARTHI Invoicing', r.title);
  doc.end();
  return done;
}
