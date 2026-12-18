import { BATCH_FIELDS, batchFieldValue, type PoContent } from '../domain/po';
import { displayDate, inr } from '../lib/format';
import { bottom, details, ensureSpace, footers, heading, INK, left, MUTED, openDoc, paragraph, RULE, table, watermark, width, type Doc } from './kit';

/*
 * The purchase order PDF, drawn from the PO's stored content (domain/po.ts) and the template version's logo. A preview of a
 * template draws the same page with sample or batch values and the word PREVIEW across it; it is never stored.
 */
const PRICING_UNIT: Record<string, string> = { PER_MONTH: 'month', PER_DAY: 'day' };

function header(doc: Doc, c: PoContent, logo: Buffer | null) {
  const x0 = left(doc);
  const w = width(doc);
  const top = doc.page.margins.top;
  let textX = x0;
  if (logo) {
    try {
      doc.image(logo, x0, top, { fit: [64, 54] });
      textX = x0 + 74;
    } catch {
      /* An unreadable image is left out rather than stopping the document. */
    }
  }
  const blockW = w * 0.58 - (textX - x0);
  const co = c.template.company;
  doc.font('B').fontSize(13).fillColor(INK).text(co.name, textX, top, { width: blockW });
  doc.font('R').fontSize(8.5).text(co.address, textX, doc.y, { width: blockW });
  if (co.gstin) doc.text(`GSTIN: ${co.gstin}`, textX, doc.y, { width: blockW });
  if (co.contact) doc.text(co.contact, textX, doc.y, { width: blockW });
  const leftBottom = Math.max(doc.y, top + (logo ? 56 : 0));

  const rx = x0 + w * 0.6;
  const rw = w * 0.4;
  doc.font('B').fontSize(15).text(c.template.title, rx, top, { width: rw, align: 'right' });
  doc.font('R').fontSize(9);
  doc.text(`PO No.: ${c.po_number}`, rx, doc.y + 4, { width: rw, align: 'right' });
  doc.text(`PO Date: ${displayDate(c.po_date)}`, rx, doc.y, { width: rw, align: 'right' });
  const y = Math.max(leftBottom, doc.y) + 8;
  doc.lineWidth(1).strokeColor(RULE).moveTo(x0, y).lineTo(x0 + w, y).stroke();
  doc.x = x0;
  doc.y = y + 8;
}

function recipient(doc: Doc, c: PoContent) {
  const r = c.template.recipient;
  if (!r) return;
  const x0 = left(doc);
  doc.font('B').fontSize(9).text('To', x0, doc.y);
  doc.font('B').fontSize(9).text(r.name, x0, doc.y, { width: width(doc) * 0.6 });
  doc.font('R').fontSize(8.5);
  if (r.address) doc.text(r.address, x0, doc.y, { width: width(doc) * 0.6 });
  if (r.gstin) doc.text(`GSTIN: ${r.gstin}`, x0, doc.y);
  doc.moveDown(0.6);
}

function financial(doc: Doc, c: PoContent) {
  const f = c.financial;
  const unit = PRICING_UNIT[f.pricing_method];
  const rateNote = unit ? `\nRate ${inr(f.fee_per_student)} per ${unit} × ${f.billing_units} ${unit}s` : '';
  const description = `${c.description}${rateNote}`;
  const taxable = f.tax_treatment === 'TAXABLE';
  heading(doc, 'Financial details');
  if (c.template.show_gst) {
    const gstLabel = taxable ? `GST ${Number(f.gst_rate)}%` : f.tax_treatment === 'EXEMPT' ? 'GST (exempt)' : 'GST (n/a)';
    table(
      doc,
      [
        { label: 'Sr.', weight: 4, align: 'center' },
        { label: 'Description of service', weight: 34 },
        { label: 'Qty', weight: 6, align: 'right' },
        { label: `Rate per student (₹)${f.fee_includes_gst ? ' incl. GST' : ''}`, weight: 13, align: 'right' },
        { label: 'Taxable value (₹)', weight: 14, align: 'right' },
        { label: `${gstLabel} (₹)`, weight: 13, align: 'right' },
        { label: 'Total (₹)', weight: 14, align: 'right' },
      ],
      [
        ['1', description, String(c.quantity), inr(f.value_per_student), inr(c.amounts.taxable), inr(c.amounts.gst), inr(c.amounts.total)],
        ['', 'TOTAL', String(c.quantity), '', inr(c.amounts.taxable), inr(c.amounts.gst), inr(c.amounts.total)],
      ],
      { bold: [1] },
    );
    doc.moveDown(0.25);
    if (f.fee_includes_gst && taxable)
      paragraph(doc, `The approved rate includes GST at ${Number(f.gst_rate)}%: the taxable value is calculated from the inclusive amount.`, 7.5);
  } else {
    table(
      doc,
      [
        { label: 'Sr.', weight: 4, align: 'center' },
        { label: 'Description of service', weight: 52 },
        { label: 'Qty', weight: 8, align: 'right' },
        { label: 'Rate per student (₹)', weight: 18, align: 'right' },
        { label: 'Amount (₹)', weight: 18, align: 'right' },
      ],
      [
        ['1', description, String(c.quantity), inr(f.value_per_student), inr(c.amounts.total)],
        ['', 'TOTAL', String(c.quantity), '', inr(c.amounts.total)],
      ],
      { bold: [1] },
    );
  }
  doc.moveDown(0.3);
  doc.font('B').fontSize(8.5).text(`Amount in words: ${c.amounts.in_words}`, left(doc), doc.y, { width: width(doc) });
}

function schedule(doc: Doc, c: PoContent) {
  if (!c.milestones.length) return;
  heading(doc, 'Milestone schedule');
  table(
    doc,
    [
      { label: 'Milestone', weight: 40 },
      { label: 'Share', weight: 10, align: 'right' },
      { label: 'Expected date', weight: 16, align: 'center' },
      { label: 'Amount incl. GST (₹)', weight: 18, align: 'right' },
    ],
    c.milestones.map((m) => [`${m.code} – ${m.name}`, `${Number(m.percentage)}%`, displayDate(m.expected_date), inr(m.total)]),
  );
  doc.moveDown(0.25);
  paragraph(doc, 'Each milestone is invoiced separately once its conditions are met, on the quantity verified for it.', 7.5);
}

function signatory(doc: Doc, c: PoContent) {
  ensureSpace(doc, 90);
  doc.moveDown(1.2);
  const w = width(doc);
  const x = left(doc) + w * 0.55;
  const bw = w * 0.45;
  doc.font('B').fontSize(9).fillColor(INK).text(`For ${c.template.company.name}`, x, doc.y, { width: bw, align: 'right' });
  doc.y += 34;
  doc.font('R').fontSize(8.5);
  if (c.template.signatory.name) doc.text(c.template.signatory.name, x, doc.y, { width: bw, align: 'right' });
  if (c.template.signatory.designation) doc.text(c.template.signatory.designation, x, doc.y, { width: bw, align: 'right' });
  doc.font('B').text('Authorised Signatory', x, doc.y, { width: bw, align: 'right' });
}

export async function renderPurchaseOrder(c: PoContent, opts: { logo: Buffer | null; preview?: boolean }): Promise<Buffer> {
  const { doc, done } = openDoc({ title: `${c.template.title} ${c.po_number}`, subject: c.description });
  if (opts.preview) {
    doc.font('B').fontSize(8).fillColor('#c0392b').text('PREVIEW – not a purchase order. Values are examples or the chosen batch.', left(doc), 18, {
      width: width(doc),
      align: 'center',
    });
    doc.fillColor(INK);
  }
  header(doc, c, opts.logo);
  recipient(doc, c);
  if (c.template.intro_text) {
    paragraph(doc, c.template.intro_text);
    doc.moveDown(0.4);
  }
  heading(doc, 'Batch details');
  details(
    doc,
    c.template.batch_fields.map((f) => [BATCH_FIELDS[f], batchFieldValue(c, f, displayDate)]),
  );
  if (c.template.show_financial_details) financial(doc, c);
  if (c.template.show_milestone_schedule) schedule(doc, c);
  if (c.template.terms_and_conditions) {
    heading(doc, 'Terms and conditions');
    paragraph(doc, c.template.terms_and_conditions);
  }
  signatory(doc, c);
  if (doc.y > bottom(doc)) doc.addPage();
  doc.fillColor(MUTED);
  footers(doc, c.template.footer_text ?? '', `PO ${c.po_number}`);
  if (opts.preview) watermark(doc, 'PREVIEW');
  doc.end();
  return done;
}
