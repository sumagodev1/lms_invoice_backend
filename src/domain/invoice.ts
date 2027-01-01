import { amountInWords, inr } from '../lib/format';
import { dec, money } from '../lib/money';
import { taxBreakup, valuePerStudent, type TaxBreakup } from './invoicing/calculation';
import { renderBasis } from './invoicing/rules';
import { workflowOf } from './invoicing';
import { annexureText, asDuration, durationText, type InvoiceLine } from './invoicing/workflow';
import type { Terms } from './milestones/engine';
import type { MilestoneTerms } from './milestones/types';

/*
 * What a tax invoice says (PRD §10), worked out once when it is issued and stored with it (`content`): the seller (company
 * profile), the buyer (client), the references (PO), the line made by the batch's Annexure service, the GST and the totals.
 * The invoice and its PDF never change afterwards (BR-18, BR-20).
 */
export interface Seller {
  id: string;
  name: string;
  address: string;
  state: string;
  state_code: string;
  country: string;
  gstin: string | null;
  pan: string | null;
  email: string | null;
  phone: string | null;
  bank_name: string | null;
  bank_account_name: string | null;
  bank_account_number: string | null;
  bank_ifsc: string | null;
  bank_branch: string | null;
  signatory_name: string | null;
  signatory_designation: string | null;
  logo_document_id: string | null;
}

export interface Buyer {
  id: string;
  name: string;
  billing_address: string;
  state: string;
  state_code: string;
  country: string;
  gstin: string | null;
  buyer_name: string | null;
  vendor_code: string | null;
  /* Missing on invoices issued before it was kept. */
  engagement_order?: string | null;
}

export interface InvoiceBatch {
  id: string;
  name: string;
  /* Its batch id in the system it comes from; missing on invoices issued before it was kept. */
  external_code?: string | null;
  /* Missing on invoices issued before centres were kept. */
  centre_name?: string | null;
  batch_quantity: number;
  approved_quantity: number | null;
  start_date: string;
  end_date: string;
  client_po_number: string | null;
  client_po_line_item: string | null;
  client_po_date?: string | null;
  /* The batch's own engagement order; null = the client's. */
  engagement_order?: string | null;
}

/* The batch as an invoice prints it: its batch id, which identifies it; the name only for a batch without one (OPEN_QUESTIONS Q-78). */
const batchId = (b: InvoiceBatch): string => b.external_code || b.name;

export interface PoReference {
  number: string;
  source: 'CLIENT' | 'SARTHI';
  purchase_order_id: string | null;
  line_item: string | null;
  /* The date of the order, when known. */
  date?: string | null;
}

/* The rate and the value of the whole batch, excluding and including GST, as the amounts table and the basis print them. */
export interface LineValues {
  unit_price_excl: string;
  unit_price_incl: string;
  batch_value: string;
}
export interface InvoiceContent {
  /*
   * 2: laid out as the client's sample of 2026-12-21, in tables; 3: as that of 2027-01-01, with room for the seal and without the
   * basis, the documents enclosed and the declaration, unless entered in the settings. Missing on the invoices issued before, which are shown as they
   * were printed. The fields marked "format 2" are missing on them too.
   */
  format?: 2 | 3;
  title: string;
  invoice_number: string;
  invoice_date: string;
  due_date: string;
  workflow: string;
  seller: Seller;
  buyer: Buyer;
  po: PoReference | null;
  program: { id: string; name: string };
  course: Terms['course'];
  /* The accounting code for services; missing on invoices issued before it existed. */
  sac_code?: string | null;
  annexure: { code: string; name: string };
  batch: InvoiceBatch;
  milestone: { id: string; sequence: number; code: string; name: string; description: string | null; percentage: string; expected_date: string | null };
  financial: Terms['financial'] & { snapshot_revision: number };
  line: Omit<InvoiceLine, 'gross'> & { gross: string } & Partial<LineValues>;
  tax: TaxBreakup;
  amount_in_words: string;
  rate_note: string | null;
  terms_and_conditions: string | null;
  footer_text: string | null;
  replaces: { id: string; invoice_number: string } | null;
  /* Format 2: the programme in the heading, the basis under the amounts, the documents sent with it, and the declaration. */
  programme?: string;
  basis?: string | null;
  documents?: string[];
  declaration?: string | null;
}
const UNITS: Record<string, string> = { PER_CANDIDATE: 'candidate', PER_MONTH: 'month', PER_DAY: 'day' };
/* 97000.00 → 97,000; 97000.50 → 97,000.50, as the basis of the sample writes a rate. */
const rupees = (v: string) => inr(v).replace(/\.00$/, '');

export function buildInvoiceContent(i: {
  number: string;
  date: string;
  dueDate: string;
  terms: Terms;
  /* The Annexure's wording of the description of service, as configured now. */
  descriptionFormat: string;
  snapshotRevision: number;
  batch: InvoiceBatch;
  milestone: MilestoneTerms & { id: string; expected_date: string | null; invoice_quantity: number };
  seller: Seller;
  buyer: Buyer;
  po: PoReference | null;
  sacCode: string | null;
  termsAndConditions: string | null;
  footer: string | null;
  replaces: { id: string; invoice_number: string } | null;
  /* The wording of the settings: the programme, the basis (none when null) and the declaration. */
  programmeFormat: string;
  basisFormat: string | null;
  declaration: string | null;
}): InvoiceContent {
  const t = i.terms;
  const row = t.annexure_row;
  const workflow = workflowOf(t.annexure);
  const wording = {
    program: t.program.name,
    course: t.course.name,
    batch: batchId(i.batch),
    centre: i.batch.centre_name ?? null,
    annexure: annexureText(t.annexure.name),
    milestone: i.milestone,
    /* The row of the Annexure says how long the programme is. */
    duration: (row?.duration && asDuration(row.duration)) || durationText(t.course.duration_value, t.course.duration_unit),
  };
  const description = workflow.describe(i.descriptionFormat, wording);
  const line = workflow.invoiceLine({ financial: t.financial, milestone: i.milestone, quantity: i.milestone.invoice_quantity, description });
  const tax = taxBreakup(line.gross, t.financial, i.seller.state_code, i.buyer.state_code);
  /* The configured rate is with or without GST: the other one is worked out. Without GST both are the same. */
  const withGst = dec(1).plus(tax.supply_type === 'NO_GST' ? 0 : dec(t.financial.gst_rate).div(100));
  const inclusive = t.financial.fee_includes_gst;
  const rate = dec(line.unit_price);
  const values: LineValues = {
    unit_price_excl: money(inclusive ? rate.div(withGst) : rate),
    unit_price_incl: money(inclusive ? rate : rate.times(withGst)),
    batch_value: money(inclusive ? valuePerStudent(t.financial).times(line.quantity).div(withGst) : valuePerStudent(t.financial).times(line.quantity)),
  };
  const basis = i.basisFormat
    ? renderBasis(i.basisFormat, {
        PERCENTAGE: dec(line.percentage).toString(),
        BATCH: batchId(i.batch),
        QUANTITY: String(line.quantity),
        RATE: rupees(values.unit_price_excl),
        RATE_WITH_GST: rupees(values.unit_price_incl),
        UNIT: UNITS[line.pricing_method] ?? 'unit',
        MILESTONE: i.milestone.name,
        ANNEXURE: annexureText(t.annexure.name),
        COURSE: t.course.name,
        PROGRAM: t.program.name,
      }) || null
    : null;
  const rateNote =
    t.financial.fee_includes_gst && tax.supply_type !== 'NO_GST'
      ? `The approved rate includes GST at ${Number(t.financial.gst_rate)}%: the taxable value is calculated from the inclusive amount.`
      : t.financial.tax_treatment === 'EXEMPT'
        ? 'GST exempt.'
        : t.financial.tax_treatment === 'NOT_APPLICABLE'
          ? 'GST not applicable.'
          : null;
  return {
    format: 3,
    title: 'TAX INVOICE',
    invoice_number: i.number,
    invoice_date: i.date,
    due_date: i.dueDate,
    workflow: t.annexure.workflow,
    seller: i.seller,
    /* The engagement order printed: the batch's own, else the client's. */
    buyer: { ...i.buyer, engagement_order: i.batch.engagement_order || i.buyer.engagement_order || null },
    po: i.po,
    program: t.program,
    course: t.course,
    sac_code: i.sacCode,
    annexure: { code: t.annexure.code, name: t.annexure.name },
    batch: i.batch,
    milestone: {
      id: i.milestone.id,
      sequence: i.milestone.sequence,
      code: i.milestone.code,
      name: i.milestone.name,
      description: i.milestone.description,
      percentage: line.percentage,
      expected_date: i.milestone.expected_date,
    },
    financial: { ...t.financial, snapshot_revision: i.snapshotRevision },
    line: { ...line, gross: line.gross.toFixed(4), ...values },
    tax,
    amount_in_words: amountInWords(tax.total),
    rate_note: rateNote,
    terms_and_conditions: i.termsAndConditions,
    footer_text: i.footer,
    replaces: i.replaces,
    /* As the sample: (Annexure-I, Sr. No. 7). */
    programme: workflow.describe(i.programmeFormat, row ? { ...wording, annexure: `${wording.annexure}, Sr. No. ${row.sr_no}` } : wording),
    basis,
    /* Not printed since the sample of 2027-01-01; kept for the invoices that were issued with them. */
    documents: [],
    declaration: i.declaration,
  };
}
