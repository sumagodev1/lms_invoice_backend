import { invoiceAmountInWords } from '../lib/format';
import { taxBreakup, type TaxBreakup } from './invoicing/calculation';
import { workflowOf } from './invoicing';
import { durationText, type InvoiceLine } from './invoicing/workflow';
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
}

export interface InvoiceBatch {
  id: string;
  name: string;
  /* Missing on invoices issued before centres were kept. */
  centre_name?: string | null;
  batch_quantity: number;
  approved_quantity: number | null;
  start_date: string;
  end_date: string;
  client_po_number: string | null;
  client_po_line_item: string | null;
}

export interface PoReference {
  number: string;
  source: 'CLIENT' | 'SARTHI';
  purchase_order_id: string | null;
  line_item: string | null;
}

export interface InvoiceContent {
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
  line: Omit<InvoiceLine, 'gross'> & { gross: string };
  tax: TaxBreakup;
  amount_in_words: string;
  rate_note: string | null;
  terms_and_conditions: string | null;
  footer_text: string | null;
  replaces: { id: string; invoice_number: string } | null;
}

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
}): InvoiceContent {
  const t = i.terms;
  const workflow = workflowOf(t.annexure);
  const description = workflow.describe(i.descriptionFormat, {
    program: t.program.name,
    course: t.course.name,
    batch: i.batch.name,
    centre: i.batch.centre_name ?? null,
    annexure: t.annexure.name,
    milestone: i.milestone,
    duration: durationText(t.course.duration_value, t.course.duration_unit),
  });
  const line = workflow.invoiceLine({ financial: t.financial, milestone: i.milestone, quantity: i.milestone.invoice_quantity, description });
  const tax = taxBreakup(line.gross, t.financial, i.seller.state_code, i.buyer.state_code);
  const rateNote =
    t.financial.fee_includes_gst && tax.supply_type !== 'NO_GST'
      ? `The approved rate includes GST at ${Number(t.financial.gst_rate)}%: the taxable value is calculated from the inclusive amount.`
      : t.financial.tax_treatment === 'EXEMPT'
        ? 'GST exempt.'
        : t.financial.tax_treatment === 'NOT_APPLICABLE'
          ? 'GST not applicable.'
          : null;
  return {
    title: 'TAX INVOICE',
    invoice_number: i.number,
    invoice_date: i.date,
    due_date: i.dueDate,
    workflow: t.annexure.workflow,
    seller: i.seller,
    buyer: i.buyer,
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
    line: { ...line, gross: line.gross.toFixed(4) },
    tax,
    amount_in_words: invoiceAmountInWords(tax.total),
    rate_note: rateNote,
    terms_and_conditions: i.termsAndConditions,
    footer_text: i.footer,
    replaces: i.replaces,
  };
}
