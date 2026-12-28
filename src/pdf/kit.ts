import path from 'node:path';
import PDFDocument from 'pdfkit';

/*
 * The building blocks of the generated documents (purchase orders, tax invoices, report exports): A4, Noto Sans (SIL Open Font
 * License, src/assets/fonts), which has the ₹ sign, ruled tables that repeat their heading on a new page, and a footer with
 * "Page n of N" on every page. A generated document is made once and its bytes are stored (BR-20), never made again.
 */
export const PDF_MIME = 'application/pdf';

const FONTS = path.join(__dirname, '..', 'assets', 'fonts');
const REGULAR = path.join(FONTS, 'NotoSansDevanagari-Regular.ttf');
const BOLD = path.join(FONTS, 'NotoSansDevanagari-Bold.ttf');

export type Doc = PDFKit.PDFDocument;
export const INK = '#111111';
export const MUTED = '#555555';
export const RULE = '#9a9a9a';
export const SHADE = '#f1ece4';

export function openDoc(info: { title: string; subject?: string; layout?: 'portrait' | 'landscape' }): { doc: Doc; done: Promise<Buffer> } {
  const doc = new PDFDocument({
    size: 'A4',
    layout: info.layout ?? 'portrait',
    margins: { top: 36, bottom: 44, left: 36, right: 36 },
    bufferPages: true,
    info: { Title: info.title, Subject: info.subject ?? info.title, Creator: 'SARTHI Invoicing', Producer: 'SARTHI Invoicing' },
  });
  doc.registerFont('R', REGULAR);
  doc.registerFont('B', BOLD);
  doc.font('R').fontSize(9).fillColor(INK);
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { doc, done };
}

export const left = (doc: Doc) => doc.page.margins.left;
export const width = (doc: Doc) => doc.page.width - doc.page.margins.left - doc.page.margins.right;
export const bottom = (doc: Doc) => doc.page.height - doc.page.margins.bottom;

/* A new page when less than `height` is left on this one. */
export function ensureSpace(doc: Doc, height: number): void {
  if (doc.y + height > bottom(doc)) {
    doc.addPage();
    doc.y = doc.page.margins.top;
  }
}

export function heading(doc: Doc, text: string): void {
  ensureSpace(doc, 40);
  doc.moveDown(0.5);
  doc.font('B').fontSize(10).fillColor(INK).text(text, left(doc), doc.y, { width: width(doc) });
  doc.moveDown(0.25);
}

export function paragraph(doc: Doc, text: string, size = 8.5): void {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (!clean) return;
  doc.font('R').fontSize(size).fillColor(INK);
  ensureSpace(doc, doc.heightOfString(clean, { width: width(doc) }) > 200 ? 40 : doc.heightOfString(clean, { width: width(doc) }) + 4);
  doc.text(clean, left(doc), doc.y, { width: width(doc) });
}

export interface Column {
  label: string;
  /* Share of the table's width. */
  weight: number;
  align?: 'left' | 'right' | 'center';
  /* A date or a count: never broken inside a word, so the column takes what it needs from the others. */
  whole?: boolean;
}

const PAD = 3.5;

/* The widths of the columns by their weight; a `whole` one is at least as wide as its longest word, heading included. */
export function columnWidths(doc: Doc, columns: Column[], rows: string[][], size: number, w: number): number[] {
  const total = columns.reduce((a, c) => a + c.weight, 0);
  const widths = columns.map((c) => (c.weight / total) * w);
  const longest = (texts: string[]) => texts.flatMap((t) => t.split(/\s+/)).reduce((a, t) => (t.length > a.length ? t : a), '');
  const needed = columns.map((c, i) => {
    if (!c.whole) return 0;
    const cell = doc.font('R').fontSize(size).widthOfString(longest(rows.map((r) => r[i] ?? '')));
    const label = Math.max(...c.label.split(/\s+/).map((t) => doc.font('B').fontSize(size).widthOfString(t)));
    return Math.max(cell, label) + PAD * 2 + 1;
  });
  const missing = widths.map((x, i) => Math.max(0, needed[i]! - x));
  const giving = widths.reduce((a, x, i) => a + (columns[i]!.whole ? 0 : x), 0);
  const taken = missing.reduce((a, x) => a + x, 0);
  /* Too many columns for the page: it stays as the weights say. */
  if (!taken || taken > giving / 2) return widths;
  return widths.map((x, i) => (columns[i]!.whole ? x + missing[i]! : x - (x / giving) * taken));
}

/* The size at which `text` fits on one line of `available` points: `size`, or smaller when it is too wide. */
export function fitSize(doc: Doc, text: string, available: number, font: 'R' | 'B', size: number): number {
  const needed = doc.font(font).fontSize(size).widthOfString(text);
  return needed > available ? (size * available) / needed : size;
}

/* A ruled table; `bold` = indexes of rows set in bold (a total). The heading is repeated on a new page. */
export function table(doc: Doc, columns: Column[], rows: string[][], opts: { bold?: number[]; size?: number } = {}): void {
  const size = opts.size ?? 8.5;
  const x0 = left(doc);
  const w = width(doc);
  const widths = columnWidths(doc, columns, rows, size, w);
  /* A number is never broken over two lines (12,34,56,789.0 / 0 reads as another amount): it is printed smaller instead. */
  const sizeOf = (cell: string, i: number, font: 'R' | 'B') =>
    columns[i]!.align === 'right' && cell && !/\s/.test(cell) ? fitSize(doc, cell, widths[i]! - PAD * 2 - 0.5, font, size) : size;
  const heightOf = (cells: string[], font: 'R' | 'B') =>
    Math.max(...cells.map((c, i) => doc.font(font).fontSize(sizeOf(c, i, font)).heightOfString(c || ' ', { width: widths[i]! - PAD * 2 }))) + PAD * 2;
  const draw = (cells: string[], font: 'R' | 'B', fill: string | null) => {
    const h = heightOf(cells, font);
    const y = doc.y;
    if (fill) doc.rect(x0, y, w, h).fill(fill);
    doc.lineWidth(0.5).strokeColor(RULE).rect(x0, y, w, h).stroke();
    let x = x0;
    cells.forEach((cell, i) => {
      if (i > 0) doc.moveTo(x, y).lineTo(x, y + h).stroke();
      doc.fillColor(INK).font(font).fontSize(sizeOf(cell, i, font)).text(cell, x + PAD, y + PAD, { width: widths[i]! - PAD * 2, align: columns[i]!.align ?? 'left' });
      x += widths[i]!;
    });
    doc.x = x0;
    doc.y = y + h;
  };
  const header = columns.map((c) => c.label);
  ensureSpace(doc, heightOf(header, 'B') + (rows[0] ? heightOf(rows[0], 'R') : 0));
  draw(header, 'B', SHADE);
  rows.forEach((r, i) => {
    const font = opts.bold?.includes(i) ? 'B' : 'R';
    if (doc.y + heightOf(r, font) > bottom(doc)) {
      doc.addPage();
      doc.y = doc.page.margins.top;
      draw(header, 'B', SHADE);
    }
    draw(r, font, null);
  });
}

/* Label / value pairs, two pairs per row, ruled. */
export function details(doc: Doc, pairs: [string, string][], size = 8.5): void {
  const rows: string[][] = [];
  for (let i = 0; i < pairs.length; i += 2) {
    const a = pairs[i]!;
    const b = pairs[i + 1];
    rows.push([a[0], a[1], b?.[0] ?? '', b?.[1] ?? '']);
  }
  const x0 = left(doc);
  const w = width(doc);
  const widths = [0.18, 0.32, 0.18, 0.32].map((f) => f * w);
  for (const r of rows) {
    doc.fontSize(size);
    const h = Math.max(...r.map((c, i) => doc.font(i % 2 === 0 ? 'B' : 'R').heightOfString(c || ' ', { width: widths[i]! - PAD * 2 }))) + PAD * 2;
    ensureSpace(doc, h);
    const y = doc.y;
    doc.lineWidth(0.5).strokeColor(RULE).rect(x0, y, w, h).stroke();
    let x = x0;
    r.forEach((cell, i) => {
      if (i > 0) doc.moveTo(x, y).lineTo(x, y + h).stroke();
      if (i % 2 === 0 && cell) doc.rect(x + 0.25, y + 0.25, widths[i]! - 0.5, h - 0.5).fill(SHADE);
      doc.fillColor(INK).font(i % 2 === 0 ? 'B' : 'R').fontSize(size).text(cell, x + PAD, y + PAD, { width: widths[i]! - PAD * 2 });
      x += widths[i]!;
    });
    doc.x = x0;
    doc.y = y + h;
  }
}

/* The footer of every page: a text on the left, "Page n of N" (and an optional reference) on the right. */
export function footers(doc: Doc, text: string, reference?: string): void {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - keep + 14;
    const x0 = left(doc);
    const w = width(doc);
    doc.lineWidth(0.5).strokeColor(RULE).moveTo(x0, y - 4).lineTo(x0 + w, y - 4).stroke();
    doc.font('R').fontSize(7).fillColor(MUTED);
    if (text) doc.text(text, x0, y, { width: w * 0.62, lineBreak: false, ellipsis: true });
    doc.text(`${reference ? `${reference} · ` : ''}Page ${i - range.start + 1} of ${range.count}`, x0, y, { width: w, align: 'right', lineBreak: false });
    doc.page.margins.bottom = keep;
  }
  doc.fillColor(INK);
}

/* A large faint word across every page (PREVIEW, CANCELLED). */
export function watermark(doc: Doc, word: string): void {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.save();
    doc.rotate(-35, { origin: [doc.page.width / 2, doc.page.height / 2] });
    doc.font('B').fontSize(84).fillColor('#c0392b').fillOpacity(0.12);
    const keep = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.text(word, 0, doc.page.height / 2 - 50, { width: doc.page.width, align: 'center', lineBreak: false });
    doc.page.margins.bottom = keep;
    doc.restore();
  }
  doc.fillOpacity(1).fillColor(INK);
}
