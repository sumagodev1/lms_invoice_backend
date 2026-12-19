import type { InvoiceContent } from '../domain/invoice';
import { addressLines, inr } from '../lib/format';
import { bottom, fitSize, footers, INK, openDoc, paragraph, type Doc } from './kit';

/*
 * The Tax Invoice PDF (PRD §10), laid out as the sample tax invoice the client gave: the logo and the heading; the seller on the left, with
 * date, invoice number, PO number and vendor code on the right; BILL TO; one table with black rules, where CGST and SGST share a
 * column; its TOTAL row; the amount in words; the bank details; the seller's name under the space for the signature.
 *
 * Every value comes from the invoice's stored content. What the sample does not have is printed only where it applies: the SAC
 * code, the share of the fee, the place of supply in another state, the invoice it replaces, terms and a footer. Drawn once and
 * kept (BR-20). The panel shows the same sheet on the page of the invoice (invoice_front, components/invoice-sheet.tsx).
 */
const X = 26;
const SIZE = 9;
/* The header: where it starts, the edge of the seller's lines, and the size of its text. */
const TOP = 20;
const LEFT = X + 16;
const HEAD = 9.5;
const THIN = 0.7;
const THICK = 1.5;
const PAD = 4;
type Line = { text: string; bold?: boolean; value?: string } | null | false | undefined;

const UNIT: Record<string, string> = { PER_CANDIDATE: 'Candidate', PER_MONTH: 'Month', PER_DAY: 'Day' };
const plain = (n: string | null | undefined) => String(Number(n ?? 0));
/* 2026-12-07 → 07/12/26, as on the sample. */
const shortDate = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
/* A state or country the address already names is not repeated. */
const unlessIn = (address: string, name: string) => !address.toLowerCase().includes(name.toLowerCase()) && name;

/* Lines of text from (x, y) down; returns where they end. `value`: after a bold label, in the plain weight. */
function lines(doc: Doc, x: number, y: number, w: number, all: Line[], size = SIZE, lineGap = -1): number {
  let at = y;
  for (const l of all) {
    if (!l) continue;
    doc.font(l.bold ? 'B' : 'R').fontSize(size).fillColor(INK).text(l.text, x, at, { width: w, lineGap, continued: !!l.value });
    if (l.value) doc.font('R').text(l.value, { width: w, lineGap });
    at = doc.y;
  }
  return at;
}

/* The logo at the top left, in a box of 150 × 50 points, never larger than it was made. Returns its height. */
function drawLogo(doc: Doc, logo: Buffer): number {
  try {
    const { width, height } = (doc as unknown as { openImage(b: Buffer): { width: number; height: number } }).openImage(logo);
    const scale = Math.min(150 / width, 50 / height, 1);
    doc.image(logo, LEFT, TOP, { width: width * scale, height: height * scale });
    return height * scale;
  } catch {
    /* An unreadable image is left out. */
    return 0;
  }
}

/*
 * The logo with the heading; the seller, every line from the same edge, with the references in a column of their own on the right;
 * under them BILL TO, set in a little, all its lines from one edge too.
 */
function header(doc: Doc, c: InvoiceContent, logo: Buffer | null): number {
  const w = doc.page.width;
  const high = logo ? drawLogo(doc, logo) : 0;
  doc.font('B').fontSize(14.5).fillColor(INK).text(c.title, 0, Math.max(TOP + 4, TOP + high / 2 - 10), { width: w, align: 'center' });
  const y = Math.max(doc.y + 14, high ? TOP + high + 10 : 0);
  const s = c.seller;
  const b = c.buyer;
  const refs: Line[] = [
    { text: `DATE: ${shortDate(c.invoice_date)}`, bold: true },
    { text: `INVOICE No. – ${c.invoice_number}`, bold: true },
    { text: `P.O. No.- ${c.po?.number ?? ''}`, bold: true },
    { text: 'Vendor Code:- ', bold: true, value: b.vendor_code ?? '' },
    !!c.replaces && { text: `Replaces invoice ${c.replaces.invoice_number}` },
  ];
  /* The column begins where the sample has it, or further left when a number needs the room. */
  const widest = Math.max(...refs.map((l) => (l ? doc.font('B').fontSize(HEAD).widthOfString(l.text + (l.value ?? '')) : 0))) + 2;
  const x = Math.max(w / 2 + 10, Math.min(w * 0.7, w - X - widest));
  const sellerEnd = lines(doc, LEFT, y, x - LEFT - 14, [
    { text: s.name, bold: true },
    ...addressLines(s.address).map((text) => ({ text })),
    !!unlessIn(s.address, s.state) && { text: s.state },
    !!s.gstin && { text: `GSTIN No. : ${s.gstin}`, bold: true },
    !!s.pan && { text: `Pan No.- ${s.pan}`, bold: true },
  ], HEAD, 0);
  const refsEnd = lines(doc, x, y + 20, w - X - x, refs, HEAD, 0);
  /* The sample leaves room under the seller, for a letterhead's window; a long address takes from it. */
  const billTo = Math.max(Math.max(sellerEnd, refsEnd) + 24, 196);
  return lines(doc, LEFT + 15, billTo, 400, [
    { text: 'BILL TO:', bold: true },
    { text: b.name, bold: true },
    ...addressLines(b.billing_address).map((text) => ({ text })),
    !!unlessIn(b.billing_address, b.state) && { text: b.state },
    !!unlessIn(b.billing_address, b.country) && { text: b.country },
    !!b.gstin && { text: `Gst No.- ${b.gstin}`, bold: true },
    !!b.buyer_name && { text: `Buyer Name :- ${b.buyer_name}`, bold: true },
    c.tax.supply_type === 'INTER_STATE' && { text: `Place of supply: ${b.state} (${b.state_code})` },
  ], HEAD, 0);
}

/* The GST column: its heading, what stands in the line (CGST over SGST), and the sum in the TOTAL row. */
function gst(c: InvoiceContent): { label: string; line: string; total: string } {
  const t = c.tax;
  if (t.supply_type === 'INTRA_STATE') return { label: `CGST (${plain(t.cgst_rate)}%)\n+\nSGST (${plain(t.sgst_rate)}%)`, line: `${inr(t.cgst)}\n+\n${inr(t.sgst)}`, total: inr(t.gst) };
  if (t.supply_type === 'INTER_STATE') return { label: `IGST (${plain(t.igst_rate)}%)`, line: inr(t.igst), total: inr(t.igst) };
  const label = c.financial.tax_treatment === 'EXEMPT' ? 'GST\n(Exempt)' : c.financial.tax_treatment === 'NOT_APPLICABLE' ? 'GST\n(Not applicable)' : 'GST (0%)';
  return { label, line: '0.00', total: '0.00' };
}

function items(doc: Doc, c: InvoiceContent, y: number): number {
  const unit = UNIT[c.line.pricing_method] ?? 'Unit';
  const monthly = c.line.pricing_method === 'PER_MONTH' || c.line.pricing_method === 'PER_DAY';
  const share = plain(c.line.percentage);
  const tax = gst(c);
  const t = c.tax;
  const description = [
    c.line.description,
    /* Quantity × unit price is the whole fee: the share invoiced now is said, unless the wording already does. */
    share !== '100' && !c.line.description.includes(`${share}%`) ? `${share}% of the fee` : '',
    c.sac_code ? `SAC: ${c.sac_code}` : '',
  ];
  const columns = [
    { w: 58, head: 'P.O. Line\nItem', line: c.po?.line_item || '1', total: '', align: 'center' },
    { w: 196, head: 'Description of Service', line: description.filter(Boolean).join('\n'), total: 'TOTAL', align: 'left' },
    { w: 64, head: 'Days/Qty', line: monthly ? `${c.line.quantity}\n× ${plain(c.line.billing_units)} ${unit.toLowerCase()}s` : String(c.line.quantity), total: '', align: 'center' },
    { w: 88, head: `UNIT PRICE\n(Per ${unit})`, line: inr(c.line.unit_price), total: '', align: 'right' },
    { w: 84, head: 'Total', line: inr(t.taxable), total: inr(t.taxable), align: 'right' },
    { w: 86, head: tax.label, line: tax.line, total: tax.total, align: 'right' },
    { w: 94, head: 'Total Amount', line: inr(t.total), total: inr(t.total), align: 'right' },
  ] as const;
  const width = doc.page.width - X * 2;
  const scale = width / columns.reduce((a, k) => a + k.w, 0);

  /* One row of cells; a number too wide for its column is printed smaller, never broken. */
  const row = (from: number, key: 'head' | 'line' | 'total', font: 'R' | 'B', least: number): number => {
    const cells = columns.map((k) => {
      const text = k[key];
      const pad = key === 'head' ? 2 : PAD;
      const w = k.w * scale - pad * 2;
      const size = key !== 'head' && k.align === 'right' ? Math.min(...text.split('\n').map((s) => fitSize(doc, s, w - 0.5, font, SIZE))) : key === 'head' ? 8.2 : SIZE;
      return { text, w, pad, size, align: key === 'head' || (key === 'total' && k.align === 'left') ? ('center' as const) : k.align };
    });
    const h = Math.max(least, ...cells.map((s) => doc.font(font).fontSize(s.size).heightOfString(s.text || ' ', { width: s.w, lineGap: -1 }) + PAD * 2));
    let x = X;
    cells.forEach((s, i) => {
      if (s.text) doc.font(font).fontSize(s.size).fillColor(INK).text(s.text, x + s.pad, from + PAD, { width: s.w, align: s.align, lineGap: -1 });
      x += columns[i]!.w * scale;
      doc.lineWidth(THIN).strokeColor(INK);
      if (i < cells.length - 1) doc.moveTo(x, from).lineTo(x, from + h).stroke();
    });
    return from + h;
  };
  const rule = (at: number, weight: number) => doc.lineWidth(weight).strokeColor(INK).moveTo(X, at).lineTo(X + width, at).stroke();

  const head = row(y, 'head', 'B', 42);
  const line = row(head, 'line', 'R', 82);
  const end = row(line, 'total', 'B', 19);
  for (const x of [X, X + width]) doc.lineWidth(THIN).strokeColor(INK).moveTo(x, y).lineTo(x, end).stroke();
  rule(y, THICK);
  rule(head, THIN);
  rule(line, THICK);
  rule(end, THICK);
  return end;
}

function closing(doc: Doc, c: InvoiceContent, from: number): void {
  const width = doc.page.width - X * 2;
  const s = c.seller;
  let y = lines(doc, X, from + 4, width, [{ text: `In Word- ${c.amount_in_words}.`, bold: true }, !!c.rate_note && { text: c.rate_note }]) + 6;
  /* The bank details and the signature stay together. */
  if (y + 190 > bottom(doc)) {
    doc.addPage();
    y = doc.page.margins.top;
  }
  y = lines(doc, X + 6, y, 330, [
    { text: 'Bank Details:', bold: true },
    !!s.bank_name && { text: s.bank_name, bold: true },
    { text: `Account Name: ${s.bank_account_name ?? ''}`, bold: true },
    { text: `A/C No.: ${s.bank_account_number ?? ''}`, bold: true },
    { text: `IFSC Code: ${s.bank_ifsc ?? ''}`, bold: true },
    { text: `BRANCH: ${s.bank_branch ?? ''}`, bold: true },
  ]);
  /* Room to sign and stamp, then who signs. */
  const x = X + width - 230;
  const sign = y + 34;
  doc.font('B').fontSize(SIZE).fillColor(INK).text(s.name.toUpperCase(), x, sign, { width: 200, align: 'right' });
  doc.font('R').text([s.signatory_name, s.signatory_designation].filter(Boolean).join('\n') || 'Authorised Signatory', x, doc.y, { width: 200, align: 'right', lineGap: -1 });
  doc.x = X;
  doc.y = Math.max(doc.y, y) + 14;
}

export async function renderTaxInvoice(c: InvoiceContent, opts: { logo: Buffer | null }): Promise<Buffer> {
  const { doc, done } = openDoc({ title: `Tax Invoice ${c.invoice_number}`, subject: c.line.description });
  doc.page.margins.left = X;
  doc.page.margins.right = X;
  closing(doc, c, items(doc, c, header(doc, c, opts.logo) + 6));
  if (c.terms_and_conditions) {
    doc.font('B').fontSize(SIZE).fillColor(INK).text('Terms and Conditions:', doc.page.margins.left, doc.y);
    paragraph(doc, c.terms_and_conditions, 8);
  }
  if (c.footer_text || doc.bufferedPageRange().count > 1) footers(doc, c.footer_text ?? '', `Invoice ${c.invoice_number}`);
  doc.end();
  return done;
}
