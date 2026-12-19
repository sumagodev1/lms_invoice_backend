import { amountInWords } from '../lib/format';
import { money, percentOf, type Amount } from '../lib/money';
import { split, valuePerStudent } from './invoicing/calculation';
import type { Terms } from './milestones/engine';

/*
 * What a purchase order says (PRD §11.3), worked out once when it is generated and stored with it (`content`), so the PO and
 * its PDF never change afterwards, whatever happens to the template, the batch or the configuration (BR-20).
 *
 * Value: quantity × the approved value per student (the rate, times the months or days when priced so), split into taxable
 * value and GST by the batch's terms (GST added to an exclusive rate, taken out of an inclusive one: OPEN_QUESTIONS Q-18).
 * The quantity is the original batch quantity, or the approved candidates when the setting po_quantity_basis says so (Q-29).
 */
export const BATCH_FIELDS = {
  PROGRAM: 'Program',
  COURSE: 'Course',
  BATCH: 'Batch',
  CENTRE: 'Centre',
  ANNEXURE: 'Annexure type',
  BATCH_QUANTITY: 'Batch quantity',
  APPROVED_QUANTITY: 'Approved candidates',
  START_DATE: 'Batch start date',
  END_DATE: 'Batch end date',
  DURATION: 'Course duration',
  CLIENT_PO_NUMBER: 'Client PO number',
  BATCH_REFERENCE: 'Batch reference (third party)',
} as const;
export type BatchField = keyof typeof BATCH_FIELDS;
export const BATCH_FIELD_KEYS = Object.keys(BATCH_FIELDS) as [BatchField, ...BatchField[]];
export const DEFAULT_BATCH_FIELDS: BatchField[] = ['PROGRAM', 'COURSE', 'BATCH', 'ANNEXURE', 'BATCH_QUANTITY', 'START_DATE', 'END_DATE'];

export type QuantityBasis = 'ORIGINAL' | 'APPROVED_ELSE_ORIGINAL';

export interface TemplateVersionContent {
  template_id: string;
  template_code: string;
  template_name: string;
  id: string;
  version: number;
  title: string;
  company_name: string;
  company_address: string;
  company_gstin: string | null;
  company_contact: string | null;
  logo_document_id: string | null;
  number_format: string;
  recipient_name: string | null;
  recipient_address: string | null;
  recipient_gstin: string | null;
  intro_text: string | null;
  batch_fields: BatchField[];
  show_financial_details: boolean;
  show_gst: boolean;
  show_milestone_schedule: boolean;
  terms_and_conditions: string | null;
  signatory_name: string | null;
  signatory_designation: string | null;
  footer_text: string | null;
}

export interface PoBatch {
  id: string;
  name: string;
  external_id: string | null;
  /* Missing on POs generated before centres were kept. */
  centre_name?: string | null;
  client_po_number: string | null;
  batch_quantity: number;
  approved_quantity: number | null;
  start_date: string;
  end_date: string;
}

export interface PoMilestone {
  sequence: number;
  code: string;
  name: string;
  percentage: string;
  expected_date: string | null;
}

export interface PoContent {
  po_number: string;
  po_date: string;
  template: {
    id: string;
    code: string;
    name: string;
    version_id: string;
    version: number;
    title: string;
    company: { name: string; address: string; gstin: string | null; contact: string | null; logo_document_id: string | null };
    recipient: { name: string; address: string | null; gstin: string | null } | null;
    intro_text: string | null;
    batch_fields: BatchField[];
    show_financial_details: boolean;
    show_gst: boolean;
    show_milestone_schedule: boolean;
    terms_and_conditions: string | null;
    signatory: { name: string | null; designation: string | null };
    footer_text: string | null;
  };
  batch: PoBatch;
  program: { id: string; name: string };
  course: Terms['course'];
  annexure: { code: string; name: string };
  financial: Terms['financial'] & { snapshot_revision: number; value_per_student: Amount };
  quantity: number;
  quantity_basis: QuantityBasis;
  description: string;
  amounts: { gross: Amount; taxable: Amount; gst: Amount; total: Amount; in_words: string };
  milestones: (PoMilestone & { taxable: Amount; gst: Amount; total: Amount })[];
}

export const poQuantity = (b: Pick<PoBatch, 'batch_quantity' | 'approved_quantity'>, basis: QuantityBasis): number =>
  basis === 'APPROVED_ELSE_ORIGINAL' && b.approved_quantity && b.approved_quantity > 0 ? b.approved_quantity : b.batch_quantity;

export const serviceDescription = (program: string, course: string, batch: string, annexure: string): string =>
  `${program} – ${course} – Batch ${batch} – ${annexure}`;

export function buildPoContent(i: {
  number: string;
  date: string;
  template: TemplateVersionContent;
  batch: PoBatch;
  terms: Terms;
  snapshotRevision: number;
  milestones: PoMilestone[];
  basis: QuantityBasis;
}): PoContent {
  const t = i.template;
  const fin = i.terms.financial;
  const quantity = poQuantity(i.batch, i.basis);
  const perStudent = valuePerStudent(fin);
  const gross = perStudent.times(quantity);
  const { taxable, gst } = split(gross, fin);
  const total = money(taxable.plus(gst));
  return {
    po_number: i.number,
    po_date: i.date,
    template: {
      id: t.template_id,
      code: t.template_code,
      name: t.template_name,
      version_id: t.id,
      version: t.version,
      title: t.title,
      company: { name: t.company_name, address: t.company_address, gstin: t.company_gstin, contact: t.company_contact, logo_document_id: t.logo_document_id },
      recipient: t.recipient_name ? { name: t.recipient_name, address: t.recipient_address, gstin: t.recipient_gstin } : null,
      intro_text: t.intro_text,
      batch_fields: t.batch_fields,
      show_financial_details: t.show_financial_details,
      show_gst: t.show_gst,
      show_milestone_schedule: t.show_milestone_schedule,
      terms_and_conditions: t.terms_and_conditions,
      signatory: { name: t.signatory_name, designation: t.signatory_designation },
      footer_text: t.footer_text,
    },
    batch: i.batch,
    program: i.terms.program,
    course: i.terms.course,
    annexure: { code: i.terms.annexure.code, name: i.terms.annexure.name },
    financial: { ...fin, snapshot_revision: i.snapshotRevision, value_per_student: money(perStudent) },
    quantity,
    quantity_basis: i.basis,
    description: serviceDescription(i.terms.program.name, i.terms.course.name, i.batch.name, i.terms.annexure.name),
    amounts: { gross: money(gross), taxable: money(taxable), gst: money(gst), total, in_words: amountInWords(total) },
    milestones: i.milestones.map((m) => {
      const part = split(percentOf(gross, m.percentage), fin);
      return { ...m, taxable: money(part.taxable), gst: money(part.gst), total: money(part.taxable.plus(part.gst)) };
    }),
  };
}

/* The printed value of a batch field. */
export function batchFieldValue(c: Pick<PoContent, 'batch' | 'program' | 'course' | 'annexure'>, field: BatchField, date: (d: string | null) => string): string {
  switch (field) {
    case 'PROGRAM':
      return c.program.name;
    case 'COURSE':
      return c.course.code ? `${c.course.name} (${c.course.code})` : c.course.name;
    case 'BATCH':
      return c.batch.name;
    case 'CENTRE':
      return c.batch.centre_name ?? '-';
    case 'ANNEXURE':
      return c.annexure.name;
    case 'BATCH_QUANTITY':
      return String(c.batch.batch_quantity);
    case 'APPROVED_QUANTITY':
      return c.batch.approved_quantity == null ? '-' : String(c.batch.approved_quantity);
    case 'START_DATE':
      return date(c.batch.start_date);
    case 'END_DATE':
      return date(c.batch.end_date);
    case 'DURATION':
      return c.course.duration_value && c.course.duration_unit ? `${c.course.duration_value} ${c.course.duration_unit.toLowerCase()}` : '-';
    case 'CLIENT_PO_NUMBER':
      return c.batch.client_po_number ?? '-';
    case 'BATCH_REFERENCE':
      return c.batch.external_id ?? '-';
  }
}
