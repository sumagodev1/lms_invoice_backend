import JSZip from 'jszip';
import type { InvoiceContent } from '../domain/invoice';
import { displayDate, inr } from '../lib/format';
import { openDoc } from '../pdf/kit';
import { gstRows, logoBox, plain, signature, UNIT } from '../pdf/tax-invoice';

/*
 * The tax invoice as a Word file, in the layout of the PDF (src/pdf/tax-invoice.ts) and from the same stored content, so both say
 * the same. The parts of the file are written here (Office Open XML in a zip). It names Calibri, the font of the client's sample,
 * which Word has itself; nothing is embedded but the logo.
 */
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

const NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
/* Measures of the PDF: points there, twentieths of a point here; font sizes in half points. */
const W = 9638;
const N = 19;
const S = 17;
const HEAD = 'D9E2F3';
const LABEL = 'EEF2F9';

/* Characters XML cannot hold are left out. */
// eslint-disable-next-line no-control-regex
const esc = (t: string) => t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

type Align = 'left' | 'right' | 'center';
interface Run {
  text: string;
  bold?: boolean;
}
const run = (r: Run, size: number, color?: string) =>
  `<w:r><w:rPr>${r.bold ? '<w:b/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr>${r.text
    .split(/\r?\n/)
    .map((t, i) => `${i ? '<w:br/>' : ''}<w:t xml:space="preserve">${esc(t)}</w:t>`)
    .join('')}</w:r>`;
const para = (runs: Run[], o: { size?: number; align?: Align; before?: number; after?: number; keep?: boolean; color?: string; rule?: boolean } = {}) =>
  `<w:p><w:pPr>${o.keep ? '<w:keepNext/><w:keepLines/>' : ''}${o.rule ? '<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="4" w:color="C00000"/></w:pBdr>' : ''}<w:spacing w:before="${o.before ?? 0}" w:after="${o.after ?? 0}"/>${o.align ? `<w:jc w:val="${o.align}"/>` : ''}</w:pPr>${runs.map((r) => run(r, o.size ?? N, o.color)).join('')}</w:p>`;

interface Cell {
  w: number;
  paras: Run[];
  fill?: string;
  align?: Align;
  size?: number;
  span?: number;
  amount?: boolean;
}
const cell = (c: Cell) =>
  `<w:tc><w:tcPr><w:tcW w:w="${c.w}" w:type="dxa"/>${c.span ? `<w:gridSpan w:val="${c.span}"/>` : ''}${c.fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${c.fill}"/>` : ''}${c.amount ? '<w:noWrap/>' : ''}</w:tcPr>${(c.paras.length ? c.paras : [{ text: '' }]).map((p) => para([p], { size: c.size, align: c.align })).join('')}</w:tc>`;
const table = (grid: number[], rows: Cell[][]) =>
  `<w:tbl><w:tblPr><w:tblW w:w="${W}" w:type="dxa"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((k) => `<w:${k} w:val="single" w:sz="4" w:space="0" w:color="7F7F7F"/>`).join('')}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="36" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="36" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${grid.map((g) => `<w:gridCol w:w="${g}"/>`).join('')}</w:tblGrid>${rows
    .map((r) => `<w:tr><w:trPr><w:cantSplit/></w:trPr>${r.map(cell).join('')}</w:tr>`)
    .join('')}</w:tbl>`;

const label = (w: number, text: string, fill = LABEL): Cell => ({ w, paras: [{ text, bold: true }], fill });
const value = (w: number, text: string): Cell => ({ w, paras: [{ text }] });
const lines = (text: string): Run[] => text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).map((x) => ({ text: x }));
const when = (v: string | null | undefined, text: string): Run[] => (v ? [{ text }] : []);

function body(c: InvoiceContent): string {
  const s = c.seller;
  const b = c.buyer;
  const l = c.line;
  const t = c.tax;
  const out: string[] = [para([{ text: c.title, bold: true }], { size: 28, align: 'center', after: 120 })];
  const gap = (after = 200) => out.push(para([], { size: 2, after }));

  /* The references. */
  const order = c.po ? `${c.po.number}${c.po.date ? ` dated ${displayDate(c.po.date)}` : ''}` : '';
  const g = [2300, 2519, 2300, 2519];
  const refs: [string, string, string, string][] = [
    ['Invoice No.', c.invoice_number, 'Invoice Date', displayDate(c.invoice_date)],
    ['Engagement Order', b.engagement_order ?? '', 'Batch-wise Order', order],
    ['Programme', c.programme ?? c.course.name, 'Place of Supply', b.state],
  ];
  out.push(
    table(g, [
      ...refs.map(([k1, v1, k2, v2]) => [label(g[0]!, k1), value(g[1]!, v1), label(g[2]!, k2), value(g[3]!, v2)]),
      ...(c.replaces ? [[label(g[0]!, 'Replaces Invoice'), { ...value(W - g[0]!, c.replaces.invoice_number), span: 3 }]] : []),
    ]),
  );
  gap();

  /* Supplier and recipient. */
  const half = W / 2;
  out.push(
    table([half, half], [
      [label(half, 'Supplier', HEAD), label(half, 'Bill To (Recipient)', HEAD)],
      [
        { w: half, paras: [{ text: s.name, bold: true }, ...lines(s.address), ...when(s.gstin, `GSTIN: ${s.gstin}`), ...when(s.pan, `PAN: ${s.pan}`), { text: `State: ${s.state}` }] },
        {
          w: half,
          paras: [
            ...(b.buyer_name ? [{ text: b.buyer_name, bold: true }, { text: b.name }] : [{ text: b.name, bold: true }]),
            ...lines(b.billing_address), ...when(b.gstin, `GSTIN: ${b.gstin}`), { text: `State: ${b.state}` }, ...when(b.vendor_code, `Vendor Code: ${b.vendor_code}`),
          ],
        },
      ],
    ]),
  );
  gap();

  /* The amounts. */
  const unit = UNIT[l.pricing_method] ?? 'Unit';
  const per = l.pricing_method === 'PER_MONTH' || l.pricing_method === 'PER_DAY';
  const w = [550, 3738, 1150, 1300, 1450, 1450];
  const head = (i: number, text: string, align?: Align): Cell => ({ w: w[i]!, paras: [{ text, bold: true }], fill: HEAD, size: S, align });
  const money = (i: number, text: string, bold = false, fill?: string): Cell => ({ w: w[i]!, paras: [{ text, bold }], align: 'right', amount: true, fill });
  const sum = (text: string, amount: string, strong = false): Cell[] => [
    { w: W - w[5]!, span: 5, paras: [{ text, bold: strong }], align: 'right', fill: strong ? LABEL : undefined },
    money(5, amount, strong, strong ? LABEL : undefined),
  ];
  out.push(
    table(w, [
      [head(0, 'Sr.'), head(1, 'Description'), head(2, 'Candidates', 'right'), head(3, `Rate per ${unit} (excl. GST)`, 'right'), head(4, 'Batch Value (excl. GST)', 'right'), head(5, `Amount Claimed – ${plain(l.percentage)}% (excl. GST)`, 'right')],
      [
        value(w[0]!, '1'),
        { w: w[1]!, paras: [{ text: l.description }, ...(per ? [{ text: `For ${plain(l.billing_units)} ${unit.toLowerCase()}s` }] : []), ...when(c.sac_code, `SAC: ${c.sac_code}`)] },
        { ...value(w[2]!, String(l.quantity)), align: 'right' },
        money(3, inr(l.unit_price_excl ?? l.unit_price)),
        money(4, l.batch_value ? inr(l.batch_value) : ''),
        money(5, inr(t.taxable)),
      ],
      sum('Total Taxable Value', inr(t.taxable), true),
      ...gstRows(c).map(([k, v]) => sum(k, v)),
      sum('Total Invoice Value (incl. GST)', inr(t.total), true),
    ]),
  );
  out.push(para([{ text: 'Amount in words: ', bold: true }, { text: c.amount_in_words }], { before: 100, after: 60 }));
  if (c.basis) out.push(para([{ text: c.basis }], { size: S, after: 40 }));
  if (c.rate_note && (!c.basis || t.supply_type === 'NO_GST')) out.push(para([{ text: c.rate_note }], { size: S, after: 40 }));
  gap(80);

  /* The bank. */
  const bank = [['Account Name', s.bank_account_name], ['Account No.', s.bank_account_number], ['IFSC', s.bank_ifsc], ['Bank', s.bank_name], ['Branch', s.bank_branch]] as const;
  out.push(table([2600, W - 2600], [[{ ...label(W, 'Bank Details for Payment', HEAD), span: 2 }], ...bank.map(([k, v]) => [label(2600, k), value(W - 2600, v ?? '')])]));
  gap();

  if (c.documents?.length) out.push(para([{ text: 'Supporting documents enclosed: ', bold: true }, { text: `${c.documents.join(', ')}.` }], { size: S, after: 60 }));
  if (c.declaration) out.push(para([{ text: 'Declaration: ', bold: true }, { text: c.declaration }], { size: S, after: 120 }));
  if (c.terms_and_conditions) out.push(para([{ text: 'Terms and Conditions: ', bold: true }, { text: c.terms_and_conditions }], { size: S, after: 120 }));

  /* The signature, kept together. */
  const signer = [s.signatory_name, s.signatory_designation].filter(Boolean).join(', ');
  out.push(para([{ text: 'For ' }, { text: s.name, bold: true }], { align: 'right', after: signature(c).room * 20 + 40, keep: true }));
  out.push(para([{ text: signature(c).text, bold: true }], { align: 'right', keep: !!signer }));
  if (signer) out.push(para([{ text: signer }], { size: S, align: 'right' }));
  return out.join('');
}

const drawing = (cx: number, cy: number, alt: string) =>
  `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="1" name="Logo" descr="${esc(alt)}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="Logo"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;

export async function renderTaxInvoiceDocx(c: InvoiceContent, opts: { logo: Buffer | null }): Promise<Buffer> {
  /* The size the PDF gives the logo; an unreadable one is left out there too. */
  const box = opts.logo ? logoBox(openDoc({ title: 'Logo' }).doc, opts.logo) : null;
  const ext = opts.logo && opts.logo[0] === 0x89 ? 'png' : 'jpeg';
  const emu = (pt: number) => Math.round(pt * 12700);
  const header = box
    ? para([], { align: 'center', rule: true }).replace('</w:p>', () => `${drawing(emu(box.width), emu(box.height), `Logo of ${c.seller.name}`)}</w:p>`)
    : para([{ text: c.seller.name, bold: true }], { size: 28, align: 'center', rule: true });
  const footer = c.footer_text || c.seller.address.replace(/\s*\r?\n\s*/g, ' ');

  const parts: Record<string, string | Buffer> = {
    '[Content_Types].xml': `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${box ? `<Default Extension="${ext}" ContentType="image/${ext}"/>` : ''}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    '_rels/.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    'docProps/core.xml': `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(`Tax Invoice ${c.invoice_number}`)}</dc:title><dc:creator>SARTHI Invoicing</dc:creator></cp:coreProperties>`,
    'word/document.xml': `${XML}<w:document ${NS}><w:body>${body(c)}<w:sectPr><w:headerReference w:type="default" r:id="rId2"/><w:footerReference w:type="default" r:id="rId3"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1700" w:right="1134" w:bottom="1100" w:left="1134" w:header="450" w:footer="450" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    'word/_rels/document.xml.rels': `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/header" Target="header1.xml"/><Relationship Id="rId3" Type="${REL}/footer" Target="footer1.xml"/></Relationships>`,
    'word/styles.xml': `${XML}<w:styles ${NS}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Nirmala UI"/><w:color w:val="111111"/><w:sz w:val="${N}"/><w:szCs w:val="${N}"/><w:lang w:val="en-IN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`,
    'word/header1.xml': `${XML}<w:hdr ${NS}>${header}</w:hdr>`,
    'word/footer1.xml': `${XML}<w:ftr ${NS}>${para([{ text: footer }], { size: 15, align: 'center', color: '555555' })}</w:ftr>`,
  };
  if (box && opts.logo) {
    parts[`word/media/logo.${ext}`] = opts.logo;
    parts['word/_rels/header1.xml.rels'] = `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/image" Target="media/logo.${ext}"/></Relationships>`;
  }
  const zip = new JSZip();
  for (const [name, data] of Object.entries(parts)) zip.file(name, data, { createFolders: false });
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
