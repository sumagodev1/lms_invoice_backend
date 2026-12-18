import ExcelJS from 'exceljs';
import { dec } from '../lib/money';
import { codeLabel, monthLabel, type ReportColumn, type RenderedReport, type ReportRow } from '../modules/reports/report.types';

/*
 * A report as an Excel workbook (PRD §15): the title and filters, then one table with a filter on its heading and a total row.
 *
 * Amounts, dates and counts are real numbers and dates, so they sort, filter and add up in Excel. An amount becomes a number only
 * here, as it is written to its cell (the file format has no decimal type); every total was already added up in decimals. Text is
 * always written as text, never as a formula, whatever it starts with.
 *
 * exceljs is used for writing only: nothing uploaded is ever read with it.
 */
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/* Indian digit grouping (1,68,000.00). A number format has room for two conditions, so negative amounts get their own format. */
const INR = '[>=10000000]##\\,##\\,##\\,##0.00;[>=100000]##\\,##\\,##0.00;#,##0.00';
const INR_NEGATIVE = '#,##0.00';
const WIDTH: Record<ReportColumn['type'], number> = { text: 22, code: 18, date: 12, datetime: 17, month: 12, int: 11, percent: 9, money: 17 };
const NUMERIC = new Set<ReportColumn['type']>(['int', 'percent', 'money']);

const utc = (date: string, time = '00:00') => new Date(`${date}T${time}:00Z`);

function write(cell: ExcelJS.Cell, column: ReportColumn, value: ReportRow[string] | undefined): void {
  cell.alignment = { vertical: 'top', horizontal: NUMERIC.has(column.type) ? 'right' : 'left', wrapText: column.type === 'text' };
  if (value === null || value === undefined || value === '') return;
  const text = String(value);
  switch (column.type) {
    case 'money':
      cell.value = Number(text);
      cell.numFmt = dec(text).lt(0) ? INR_NEGATIVE : INR;
      break;
    case 'percent':
      cell.value = Number(text);
      cell.numFmt = '0.00';
      break;
    case 'int':
      cell.value = Number(text);
      cell.numFmt = '0';
      break;
    case 'date':
      cell.value = utc(text);
      cell.numFmt = 'dd/mm/yyyy';
      break;
    case 'datetime':
      cell.value = utc(text.slice(0, 10), text.slice(11, 16));
      cell.numFmt = 'dd/mm/yyyy hh:mm';
      break;
    case 'month':
      cell.value = monthLabel(text);
      break;
    case 'code':
      cell.value = codeLabel(text);
      break;
    default:
      cell.value = text;
  }
}

export async function renderReportWorkbook(r: RenderedReport): Promise<Buffer> {
  const book = new ExcelJS.Workbook();
  book.creator = 'SARTHI Invoicing';
  /* A sheet name has at most 31 characters. */
  const sheet = book.addWorksheet(r.title.replace(/ Report$/, '').slice(0, 31), {
    pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 },
  });
  sheet.columns = r.columns.map((c) => ({ width: Math.max(WIDTH[c.type], Math.min(c.label.length + 2, 24)) }));

  sheet.addRow([r.title]).font = { bold: true, size: 14 };
  for (const [label, value] of r.filters) sheet.addRow([`${label}: ${value}`]);
  for (const note of r.notes) sheet.addRow([note]).font = { italic: true, color: { argb: 'FF555555' } };
  sheet.addRow([]);

  const thin = { style: 'thin' as const, color: { argb: 'FF9A9A9A' } };
  const border = { top: thin, left: thin, bottom: thin, right: thin };
  const header = sheet.addRow(r.columns.map((c) => c.label));
  header.eachCell((cell, i) => {
    cell.font = { bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1ECE4' } };
    cell.alignment = { vertical: 'middle', wrapText: true, horizontal: NUMERIC.has(r.columns[i - 1]!.type) ? 'right' : 'left' };
    cell.border = border;
  });
  for (const row of r.rows) {
    const line = sheet.addRow([]);
    r.columns.forEach((c, i) => {
      const cell = line.getCell(i + 1);
      write(cell, c, row[c.key]);
      cell.border = border;
    });
  }
  sheet.autoFilter = { from: { row: header.number, column: 1 }, to: { row: header.number + r.rows.length, column: r.columns.length } };
  sheet.views = [{ state: 'frozen', ySplit: header.number }];
  sheet.pageSetup.printTitlesRow = `${header.number}:${header.number}`;

  if (r.rows.length && r.columns.some((c) => c.total)) {
    const line = sheet.addRow([]);
    r.columns.forEach((c, i) => {
      const cell = line.getCell(i + 1);
      if (c.total) write(cell, c, r.totals[c.key]);
      else if (i === 0) cell.value = 'TOTAL';
      cell.font = { bold: true };
      cell.border = border;
    });
  }
  if (!r.rows.length) sheet.addRow(['No records for these filters.']);
  return Buffer.from(await book.xlsx.writeBuffer());
}
