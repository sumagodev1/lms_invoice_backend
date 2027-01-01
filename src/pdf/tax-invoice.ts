import type { InvoiceContent } from '../domain/invoice';
import { displayDate, inr } from '../lib/format';
import { fitSize, INK, MUTED, openDoc, type Doc } from './kit';

/* The signature as the invoice was issued with it: since the sample of 2027-01-01 with room for the seal above it. */
export const signature = (c: InvoiceContent) => (c.format === 3 ? { text: 'Authorised Signatory', room: 98 } : { text: 'Authorised Signatory (Signature & Seal)', room: 18 });

/*
 * The tax invoice, laid out as the client's samples of 2026-12-21 and 2027-01-01: the logo across the top over a red rule, TAX INVOICE, the
 * references in a shaded table, supplier and recipient side by side, the amounts with their GST, the amount in words, the basis,
 * the bank details, the documents enclosed, the declaration and the signature; the seller's address at the foot of each page.
 * Measures in points from the sample (A4, margins 2 cm at the sides). The sample is set in Calibri, which may not be shipped with
 * the module: Noto Sans is used, a little smaller, so that the lines break where the sample's do.
 *
 * Every value comes from the invoice's content, stored when it was issued. Invoices issued before this layout keep the PDF they
 * were issued with (it is stored, never made again).
 */
const PAGE_H = 841.89;
const L = 56.7;
const W = 481.9;
const MARGINS = { top: 85, bottom: 55, left: L, right: 595.28 - L - W };
/* 9.5 and 8.5 points of Calibri in the sample. */
const N = 8.8;
const S = 7.9;
const HEAD_FILL = '#D9E2F3';
const LABEL_FILL = '#EEF2F9';
const RED = '#C00000';
const BORDER = 0.5;
const LINE = '#7F7F7F';
const PX = 5.4;
const PY = 2.8;

type Para = { text: string; bold?: boolean };
interface Cell {
  w: number;
  paras: Para[];
  fill?: string;
  align?: 'left' | 'right' | 'center';
  size?: number;
  /* An amount: never broken over two lines, printed smaller instead. */
  amount?: boolean;
  /* A heading: no word broken inside, printed smaller instead. */
  whole?: boolean;
}

export const UNIT: Record<string, string> = { PER_CANDIDATE: 'Candidate', PER_MONTH: 'Month', PER_DAY: 'Day' };
export const plain = (n: string | null | undefined) => String(Number(n ?? 0));
const one = (text: string, bold = false): Para[] => [{ text, bold }];
const label = (w: number, text: string, fill = LABEL_FILL): Cell => ({ w, paras: one(text, true), fill });
const value = (w: number, text: string): Cell => ({ w, paras: one(text) });

const longest = (text: string) => text.split(/\s+/).reduce((a, t) => (t.length > a.length ? t : a), '');
function sizeOf(doc: Doc, c: Cell, p: Para): number {
  const font = p.bold ? 'B' : 'R';
  if (c.amount) return fitSize(doc, p.text, c.w - PX * 2 - 0.5, font, c.size ?? N);
  if (c.whole) return fitSize(doc, longest(p.text), c.w - PX * 2 - 0.5, font, c.size ?? N);
  return c.size ?? N;
}
function heightOf(doc: Doc, c: Cell): number {
  const lines = c.paras.reduce((h, p) => h + doc.font(p.bold ? 'B' : 'R').fontSize(sizeOf(doc, c, p)).heightOfString(p.text || ' ', { width: c.w - PX * 2, lineGap: -0.5 }), 0);
  return lines + PY * 2;
}

/* A row of cells from the left margin, on a new page when it does not fit on this one. Returns where it ends. */
function row(doc: Doc, y: number, cells: Cell[]): number {
  const h = Math.max(...cells.map((c) => heightOf(doc, c)));
  let top = y;
  if (top + h > PAGE_H - MARGINS.bottom) {
    doc.addPage();
    top = MARGINS.top;
  }
  let x = L;
  for (const c of cells) {
    if (c.fill) doc.rect(x, top, c.w, h).fill(c.fill);
    let at = top + PY;
    for (const p of c.paras) {
      doc.font(p.bold ? 'B' : 'R').fontSize(sizeOf(doc, c, p)).fillColor(INK).text(p.text, x + PX, at, { width: c.w - PX * 2, align: c.align ?? 'left', lineGap: -0.5 });
      at = doc.y;
    }
    doc.lineWidth(BORDER).strokeColor(LINE).rect(x, top, c.w, h).stroke();
    x += c.w;
  }
  return top + h;
}

/* A paragraph across the page, of runs in the plain or bold weight. */
function paragraph(doc: Doc, y: number, runs: Para[], size: number, opts: { before?: number; after?: number } = {}): number {
  const text = runs.map((r) => r.text).join('');
  let top = y + (opts.before ?? 0);
  const h = doc.font('R').fontSize(size).heightOfString(text, { width: W });
  if (top + h > PAGE_H - MARGINS.bottom) {
    doc.addPage();
    top = MARGINS.top;
  }
  runs.forEach((r, i) => {
    const options = { width: W, continued: i < runs.length - 1, lineGap: -0.5 };
    doc.font(r.bold ? 'B' : 'R').fontSize(size).fillColor(INK);
    if (i === 0) doc.text(r.text, L, top, options);
    else doc.text(r.text, options);
  });
  return doc.y + (opts.after ?? 0);
}

/* The logo across the top, centred, in a box of 450 × 51 points as the sample's, never larger than it was made. */
export function logoBox(doc: Doc, logo: Buffer | null): { width: number; height: number } | null {
  if (!logo) return null;
  try {
    const { width, height } = (doc as unknown as { openImage(b: Buffer): { width: number; height: number } }).openImage(logo);
    const scale = Math.min(450 / width, 51 / height, 1);
    return { width: width * scale, height: height * scale };
  } catch {
    /* An unreadable image is left out. */
    return null;
  }
}

/* On every page: the logo (or the seller's name) over a red rule, and the footer. */
function frame(doc: Doc, c: InvoiceContent, logo: Buffer | null) {
  const box = logoBox(doc, logo);
  const footer = c.footer_text || c.seller.address.replace(/\s*\r?\n\s*/g, ' ');
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const keep = doc.page.margins;
    doc.page.margins = { top: 0, bottom: 0, left: 0, right: 0 };
    let rule: number;
    if (box && logo) {
      doc.image(logo, L + (W - box.width) / 2, 22.5, { width: box.width, height: box.height });
      rule = 22.5 + box.height + 4;
    } else {
      doc.font('B').fontSize(14).fillColor(INK).text(c.seller.name, L, 30, { width: W, align: 'center' });
      rule = doc.y + 4;
    }
    doc.lineWidth(1).strokeColor(RED).moveTo(L, rule).lineTo(L + W, rule).stroke();
    doc.font('R').fontSize(7).fillColor(MUTED).text(footer, L, PAGE_H - 22.5 - 9, { width: W, align: 'center', lineBreak: false, height: 9, ellipsis: true });
    doc.page.margins = keep;
  }
}

export function gstRows(c: InvoiceContent): [string, string][] {
  const t = c.tax;
  if (t.supply_type === 'INTRA_STATE') return [[`CGST @ ${plain(t.cgst_rate)}%`, inr(t.cgst)], [`SGST @ ${plain(t.sgst_rate)}%`, inr(t.sgst)]];
  if (t.supply_type === 'INTER_STATE') return [[`IGST @ ${plain(t.igst_rate)}%`, inr(t.igst)]];
  return [[c.financial.tax_treatment === 'EXEMPT' ? 'GST (Exempt)' : c.financial.tax_treatment === 'NOT_APPLICABLE' ? 'GST (Not applicable)' : 'GST @ 0%', '0.00']];
}

function body(doc: Doc, c: InvoiceContent) {
  const s = c.seller;
  const b = c.buyer;
  const l = c.line;
  const t = c.tax;
  let y = MARGINS.top;
  doc.font('B').fontSize(14).fillColor(INK).text(c.title, L, y, { width: W, align: 'center' });
  y = doc.y + 8;

  /* The references. */
  const order = c.po ? `${c.po.number}${c.po.date ? ` dated ${displayDate(c.po.date)}` : ''}` : '';
  const refs: [string, string][][] = [
    [['Invoice No.', c.invoice_number], ['Invoice Date', displayDate(c.invoice_date)]],
    [['Engagement Order', b.engagement_order ?? ''], ['Batch-wise Order', order]],
    [['Programme', c.programme ?? c.course.name], ['Place of Supply', b.state]],
  ];
  for (const r of refs) y = row(doc, y, r.flatMap(([k, v], i) => [label(115, k), value(i ? 125.95 : 125.95, v)]));
  if (c.replaces) y = row(doc, y, [label(115, 'Replaces Invoice'), value(366.9, c.replaces.invoice_number)]);
  y += 14;

  /* Supplier and recipient. */
  y = row(doc, y, [label(240.95, 'Supplier', HEAD_FILL), label(240.95, 'Bill To (Recipient)', HEAD_FILL)]);
  const lines = (text: string) => text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).map((x) => ({ text: x }));
  y = row(doc, y, [
    { w: 240.95, paras: [{ text: s.name, bold: true }, ...lines(s.address), ...(s.gstin ? one(`GSTIN: ${s.gstin}`) : []), ...(s.pan ? one(`PAN: ${s.pan}`) : []), ...one(`State: ${s.state}`)] },
    {
      w: 240.95,
      paras: [
        /* "The Registrar" over the institution, as the sample has it: the buyer named on the client, then the client. */
        ...(b.buyer_name ? [{ text: b.buyer_name, bold: true }, { text: b.name }] : [{ text: b.name, bold: true }]),
        ...lines(b.billing_address),
        ...(b.gstin ? one(`GSTIN: ${b.gstin}`) : []),
        ...one(`State: ${b.state}`),
        ...(b.vendor_code ? one(`Vendor Code: ${b.vendor_code}`) : []),
      ],
    },
  ]);
  y += 14;

  /* The amounts. */
  const unit = UNIT[l.pricing_method] ?? 'Unit';
  const per = l.pricing_method === 'PER_MONTH' || l.pricing_method === 'PER_DAY';
  const share = plain(l.percentage);
  const w = [27.5, 209.4, 52.5, 62.5, 65, 65];
  const head = (i: number, text: string, align: Cell['align'] = 'left'): Cell => ({ w: w[i]!, paras: one(text, true), fill: HEAD_FILL, size: S, align, whole: true });
  y = row(doc, y, [head(0, 'Sr.'), head(1, 'Description'), head(2, 'Candidates', 'right'), head(3, `Rate per ${unit} (excl. GST)`, 'right'), head(4, 'Batch Value (excl. GST)', 'right'), head(5, `Amount Claimed – ${share}% (excl. GST)`, 'right')]);
  const money = (i: number, v: string, bold = false, fill?: string): Cell => ({ w: w[i]!, paras: one(v, bold), align: 'right', amount: true, fill });
  y = row(doc, y, [
    value(w[0]!, '1'),
    { w: w[1]!, paras: [{ text: l.description }, ...(per ? one(`For ${plain(l.billing_units)} ${unit.toLowerCase()}s`) : []), ...(c.sac_code ? one(`SAC: ${c.sac_code}`) : [])] },
    { ...value(w[2]!, String(l.quantity)), align: 'right' },
    money(3, inr(l.unit_price_excl ?? l.unit_price)),
    money(4, l.batch_value ? inr(l.batch_value) : ''),
    money(5, inr(t.taxable)),
  ]);
  const span = w.slice(0, 5).reduce((a, x) => a + x, 0);
  const sum = (text: string, amount: string, strong = false) =>
    row(doc, y, [{ w: span, paras: one(text, strong), align: 'right', fill: strong ? LABEL_FILL : undefined }, money(5, amount, strong, strong ? LABEL_FILL : undefined)]);
  y = sum('Total Taxable Value', inr(t.taxable), true);
  for (const [k, v] of gstRows(c)) y = sum(k, v);
  y = sum('Total Invoice Value (incl. GST)', inr(t.total), true);

  y = paragraph(doc, y, [{ text: 'Amount in words: ', bold: true }, { text: c.amount_in_words }], N, { before: 5, after: 3 });
  if (c.basis) y = paragraph(doc, y, [{ text: c.basis }], S, { after: 2 });
  if (c.rate_note && (!c.basis || t.supply_type === 'NO_GST')) y = paragraph(doc, y, [{ text: c.rate_note }], S, { after: 2 });
  y += 4;

  /* The bank. */
  y = row(doc, y, [label(W, 'Bank Details for Payment', HEAD_FILL)]);
  for (const [k, v] of [['Account Name', s.bank_account_name], ['Account No.', s.bank_account_number], ['IFSC', s.bank_ifsc], ['Bank', s.bank_name], ['Branch', s.bank_branch]] as const)
    y = row(doc, y, [label(130, k), value(351.9, v ?? '')]);
  y += 16;

  if (c.documents?.length) y = paragraph(doc, y, [{ text: 'Supporting documents enclosed: ', bold: true }, { text: `${c.documents.join(', ')}.` }], S, { after: 3 });
  if (c.declaration) y = paragraph(doc, y, [{ text: 'Declaration: ', bold: true }, { text: c.declaration }], S, { after: 6 });
  if (c.terms_and_conditions) y = paragraph(doc, y, [{ text: 'Terms and Conditions: ', bold: true }, { text: c.terms_and_conditions }], S, { after: 6 });

  /* The signature, kept together. */
  const signer = [s.signatory_name, s.signatory_designation].filter(Boolean).join(', ');
  const sign = signature(c);
  if (y + 42 + sign.room > PAGE_H - MARGINS.bottom) {
    doc.addPage();
    y = MARGINS.top;
  }
  const lead = doc.font('R').fontSize(N).widthOfString('For ');
  const name = Math.min(W - lead, doc.font('B').fontSize(N).widthOfString(s.name));
  doc.font('R').fontSize(N).fillColor(INK).text('For ', L + W - lead - name, y, { lineBreak: false });
  doc.font('B').text(s.name, L + W - name, y, { width: name, lineBreak: false, ellipsis: true });
  y += 12 + sign.room;
  doc.font('B').fontSize(N).text(sign.text, L, y, { width: W, align: 'right' });
  if (signer) doc.font('R').fontSize(S).text(signer, L, doc.y, { width: W, align: 'right' });
}

export async function renderTaxInvoice(c: InvoiceContent, opts: { logo: Buffer | null }): Promise<Buffer> {
  const { doc, done } = openDoc({ title: `Tax Invoice ${c.invoice_number}`, subject: c.line.description });
  Object.assign(doc.options, { margins: MARGINS });
  doc.page.margins = { ...MARGINS };
  body(doc, c);
  frame(doc, c, opts.logo);
  doc.end();
  return done;
}
