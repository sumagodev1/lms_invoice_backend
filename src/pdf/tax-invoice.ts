import type { InvoiceContent } from '../domain/invoice';
import { displayDate, inr } from '../lib/format';
import { ensureSpace, footers, INK, left, MUTED, openDoc, paragraph, RULE, SHADE, table, width, type Doc } from './kit';

/*
 * The Tax Invoice PDF (PRD §10), after the layout of the sample tax invoice: TAX INVOICE heading; the seller (name, address,
 * GSTIN, PAN) on the left and date, invoice number, PO number and vendor code on the right; BILL TO; the table P.O. Line Item /
 * Description of Service / Days/Qty / Unit Price / Total / CGST + SGST (or IGST) / Total Amount with its TOTAL row; the amount in
 * words; bank details; the signatory of the seller. Drawn once from the invoice's stored content and kept (BR-20).
 */
const PAD = 5;
type Line = { text: string; bold?: boolean; size?: number };
const UNIT: Record<string, string> = { PER_MONTH: 'month', PER_DAY: 'day' };

/* The height of a box of lines of text. */
const measure = (doc: Doc, lines: Line[], w: number) =>
  lines.reduce((a, l) => a + doc.font(l.bold ? 'B' : 'R').fontSize(l.size ?? 8.5).heightOfString(l.text || ' ', { width: w - PAD * 2 }) + 1, PAD * 2);

/* A ruled box with lines of text, optionally shaded; returns its height and leaves the cursor below it. */
function box(doc: Doc, x: number, y: number, w: number, lines: Line[], minHeight = 0, shade = false): number {
  const h = Math.max(measure(doc, lines, w), minHeight);
  if (shade) doc.rect(x, y, w, h).fill(SHADE);
  doc.lineWidth(0.6).strokeColor(RULE).rect(x, y, w, h).stroke();
  let cy = y + PAD;
  for (const l of lines) {
    doc.font(l.bold ? 'B' : 'R').fontSize(l.size ?? 8.5).fillColor(INK).text(l.text, x + PAD, cy, { width: w - PAD * 2 });
    cy = doc.y + 1;
  }
  doc.x = x;
  doc.y = y + h;
  return h;
}

function header(doc: Doc, c: InvoiceContent, logo: Buffer | null) {
  const x0 = left(doc);
  const w = width(doc);
  const top = doc.page.margins.top;
  if (logo) {
    try {
      doc.image(logo, x0, top - 4, { fit: [70, 40] });
    } catch {
      /* An unreadable image is left out. */
    }
  }
  doc.font('B').fontSize(16).fillColor(INK).text(c.title, x0, top, { width: w, align: 'center' });
  const y = Math.max(doc.y, top + (logo ? 40 : 0)) + 8;
  const s = c.seller;
  const lw = w * 0.58;
  const sellerLines: Line[] = [
    { text: s.name, bold: true, size: 11 },
    { text: s.address },
    { text: `State: ${s.state} (${s.state_code})` },
    ...(s.gstin ? [{ text: `GSTIN: ${s.gstin}` }] : []),
    ...(s.pan ? [{ text: `PAN: ${s.pan}` }] : []),
    ...(s.email || s.phone ? [{ text: [s.email, s.phone].filter(Boolean).join(' · ') }] : []),
  ];
  const refLines: Line[] = [
    { text: `Date: ${displayDate(c.invoice_date)}` },
    { text: `Invoice No.: ${c.invoice_number}`, bold: true },
    { text: `P.O. No.: ${c.po?.number ?? '-'}` },
    { text: `Vendor Code: ${c.buyer.vendor_code ?? '-'}` },
    { text: `Payment due: ${displayDate(c.due_date)}` },
    ...(c.replaces ? [{ text: `Replaces invoice ${c.replaces.invoice_number}`, size: 7.5 }] : []),
  ];
  const h = Math.max(measure(doc, sellerLines, lw), measure(doc, refLines, w - lw));
  box(doc, x0, y, lw, sellerLines, h);
  box(doc, x0 + lw, y, w - lw, refLines, h);
  doc.y = y + h;

  const b = c.buyer;
  const billLines: Line[] = [
    { text: 'BILL TO', bold: true, size: 8 },
    { text: b.name, bold: true, size: 10 },
    { text: b.billing_address },
    { text: `State: ${b.state} (${b.state_code}) · ${b.country}` },
    ...(b.gstin ? [{ text: `GST No.: ${b.gstin}` }] : []),
    ...(b.buyer_name ? [{ text: `Buyer: ${b.buyer_name}` }] : []),
  ];
  box(doc, x0, doc.y, w, billLines);
  doc.y += 8;
}

function items(doc: Doc, c: InvoiceContent) {
  const t = c.tax;
  const unit = UNIT[c.line.pricing_method];
  const qty = unit ? `${c.line.quantity}\n× ${Number(c.line.billing_units)} ${unit}s` : String(c.line.quantity);
  const base = [
    { label: 'P.O. Line Item', weight: 8, align: 'center' as const },
    { label: 'Description of Service', weight: 29 },
    { label: 'Days/Qty', weight: 8, align: 'right' as const },
    { label: unit ? `Unit Price (Per ${unit[0]!.toUpperCase()}${unit.slice(1)}) (₹)` : 'Unit Price (₹)', weight: 11, align: 'right' as const },
    { label: 'Share', weight: 7, align: 'right' as const },
    { label: 'Total (₹)', weight: 11, align: 'right' as const },
  ];
  const lineItem = c.po?.line_item ?? '-';
  const first = [lineItem, c.sac_code ? `${c.line.description}\nSAC: ${c.sac_code}` : c.line.description, qty, inr(c.line.unit_price), `${Number(c.line.percentage)}%`, inr(t.taxable)];
  const total = ['', 'TOTAL', '', '', '', inr(t.taxable)];
  if (t.supply_type === 'INTRA_STATE') {
    table(
      doc,
      [...base, { label: `CGST (${Number(t.cgst_rate)}%) (₹)`, weight: 10, align: 'right' }, { label: `SGST (${Number(t.sgst_rate)}%) (₹)`, weight: 10, align: 'right' }, { label: 'Total Amount (₹)', weight: 12, align: 'right' }],
      [
        [...first, inr(t.cgst), inr(t.sgst), inr(t.total)],
        [...total, inr(t.cgst), inr(t.sgst), inr(t.total)],
      ],
      { bold: [1], size: 8 },
    );
  } else if (t.supply_type === 'INTER_STATE') {
    table(
      doc,
      [...base, { label: `IGST (${Number(t.igst_rate)}%) (₹)`, weight: 12, align: 'right' }, { label: 'Total Amount (₹)', weight: 13, align: 'right' }],
      [
        [...first, inr(t.igst), inr(t.total)],
        [...total, inr(t.igst), inr(t.total)],
      ],
      { bold: [1], size: 8 },
    );
  } else {
    const label = c.financial.tax_treatment === 'EXEMPT' ? 'GST (Exempt)' : 'GST (N/A)';
    table(
      doc,
      [...base, { label, weight: 12, align: 'right' }, { label: 'Total Amount (₹)', weight: 13, align: 'right' }],
      [
        [...first, '0.00', inr(t.total)],
        [...total, '0.00', inr(t.total)],
      ],
      { bold: [1], size: 8 },
    );
  }
  if (c.rate_note) {
    doc.moveDown(0.25);
    paragraph(doc, c.rate_note, 7.5);
  }
  doc.moveDown(0.4);
  const x0 = left(doc);
  const w = width(doc);
  ensureSpace(doc, 30);
  box(doc, x0, doc.y, w, [{ text: `Amount in words: ${c.amount_in_words}`, bold: true }], 0, true);
  doc.y += 8;
}

function bankAndSignatory(doc: Doc, c: InvoiceContent) {
  const s = c.seller;
  const x0 = left(doc);
  const w = width(doc);
  const bank: Line[] = [
    { text: 'Bank Details', bold: true },
    { text: `Bank Name: ${s.bank_name ?? '-'}` },
    { text: `Account Name: ${s.bank_account_name ?? '-'}` },
    { text: `Account No.: ${s.bank_account_number ?? '-'}` },
    { text: `IFSC Code: ${s.bank_ifsc ?? '-'}` },
    { text: `Branch: ${s.bank_branch ?? '-'}` },
  ];
  ensureSpace(doc, 110);
  const y = doc.y;
  const lw = w * 0.55;
  const h = box(doc, x0, y, lw, bank, 96);
  doc.lineWidth(0.6).strokeColor(RULE).rect(x0 + lw, y, w - lw, h).stroke();
  const sx = x0 + lw + PAD;
  const sw = w - lw - PAD * 2;
  doc.font('B').fontSize(9).fillColor(INK).text(`For ${s.name}`, sx, y + PAD, { width: sw, align: 'right' });
  const signY = y + h - PAD - 34;
  doc.font('R').fontSize(8.5);
  if (s.signatory_name) doc.text(s.signatory_name, sx, signY, { width: sw, align: 'right' });
  if (s.signatory_designation) doc.text(s.signatory_designation, sx, doc.y, { width: sw, align: 'right' });
  doc.font('B').text('Authorised Signatory', sx, y + h - PAD - 11, { width: sw, align: 'right' });
  doc.x = x0;
  doc.y = y + h + 8;
}

export async function renderTaxInvoice(c: InvoiceContent, opts: { logo: Buffer | null }): Promise<Buffer> {
  const { doc, done } = openDoc({ title: `Tax Invoice ${c.invoice_number}`, subject: c.line.description });
  header(doc, c, opts.logo);
  items(doc, c);
  bankAndSignatory(doc, c);
  if (c.terms_and_conditions) {
    ensureSpace(doc, 40);
    doc.font('B').fontSize(9).fillColor(INK).text('Terms and Conditions', left(doc), doc.y);
    paragraph(doc, c.terms_and_conditions, 8);
  }
  doc.fillColor(MUTED);
  footers(doc, c.footer_text ?? 'This is a computer-generated invoice.', `Invoice ${c.invoice_number}`);
  doc.end();
  return done;
}
