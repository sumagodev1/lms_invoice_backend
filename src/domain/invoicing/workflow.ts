import { displayDate } from '../../lib/format';
import { dec, money, percentOf, type Amount, type Dec } from '../../lib/money';
import { valuePerStudent, type RateTerms } from './calculation';
import { renderDescription, type AnnexureRules } from './rules';
import {
  KIND_LABEL,
  TYPE_LABEL,
  type EligibilityContext,
  type MilestoneTerms,
  type VerificationKind,
} from '../milestones/types';

/*
 * What an Annexure's invoice-generation service provides (PRD §7.6). Annexure 1 and 2 each have their
 * own service (annexure1.ts, annexure2.ts) and every Annexure a user adds has standard.ts, working by its own configured rules: milestone types, verifications, structure and invoice
 * text. They share only the helpers below and the common services (numbering, PDF, payments, audit).
 */
export interface AnnexureWorkflow {
  readonly key: 'ANNEXURE_1' | 'ANNEXURE_2' | 'STANDARD';
  readonly label: string;
  readonly rules: AnnexureRules;
  /* Annexure-specific rules a milestone set must meet before it can be activated. */
  validateSet(items: MilestoneTerms[]): string[];
  /* What still stops invoicing this milestone, by this Annexure's conditions. */
  conditionBlockers(m: MilestoneTerms, ctx: EligibilityContext): string[];
  /* The invoice's description of service (PRD §10.5), in this Annexure's configured wording. */
  describe(format: string, d: DescriptionInput): string;
  /* The invoice line of a milestone (PRD §7.5): this Annexure's milestone, percentage and the batch's own terms. */
  invoiceLine(i: LineInput): InvoiceLine;
}

export interface DescriptionInput {
  program: string;
  course: string;
  batch: string;
  centre: string | null;
  annexure: string;
  milestone: MilestoneTerms;
  duration: string | null;
}

export interface LineInput {
  financial: RateTerms;
  milestone: MilestoneTerms;
  quantity: number;
  description: string;
}

export interface InvoiceLine {
  description: string;
  quantity: number;
  /* The configured rate (per student, or per month / day when priced so). */
  unit_price: Amount;
  pricing_method: string;
  billing_units: string | null;
  percentage: string;
  /* quantity × value per student × percentage / 100, before GST is split out; rounded only when taxes are worked out. */
  gross: Dec;
}

/*
 * The verifications a milestone needs: those its type always needs, plus those its configuration adds. Where invoices do not wait
 * for verifications (`verify` false) only the placement remains: it is the condition itself, as it says how many were placed.
 */
export function neededKinds(rules: AnnexureRules, m: Pick<MilestoneTerms, 'eligibility_type' | 'required_verifications'>, verify: boolean): VerificationKind[] {
  const all = [...new Set([...(rules.milestone_types[m.eligibility_type] ?? []), ...m.required_verifications])];
  return verify ? all : all.filter((k) => k === 'PLACEMENT');
}

/* Shared: each needed verification approved (or only submitted, when the milestone needs no approval), with its documents. */
export function verificationBlockers(kinds: VerificationKind[], m: MilestoneTerms, ctx: EligibilityContext): string[] {
  /* Documents belong to a verification: without one there is nowhere to put them. */
  if (!ctx.verify && !kinds.length) return [];
  const out: string[] = [];
  for (const kind of kinds) {
    const v = ctx.verifications.get(kind);
    if (!v) out.push(`${KIND_LABEL[kind]} verification has not been submitted`);
    else if (v.status !== 'APPROVED' && m.requires_approval) out.push(`${KIND_LABEL[kind]} verification is waiting for approval`);
  }
  const attached = new Set(kinds.flatMap((k) => ctx.verifications.get(k)?.documents ?? []));
  for (const d of m.required_documents) if (!attached.has(d.code)) out.push(`Document missing: ${d.label}`);
  return out;
}

/* Shared: the placement condition of PRD §6.2 against this milestone's own threshold. */
export function placementBlockers(m: MilestoneTerms, ctx: EligibilityContext): string[] {
  const v = ctx.verifications.get('PLACEMENT');
  if (!m.placement_threshold) return ['No placement threshold is configured for this milestone'];
  if (!v || v.placement_percentage === null) return [];
  return dec(v.placement_percentage).lt(m.placement_threshold)
    ? [`Placement ${v.placement_percentage}% is below the required ${dec(m.placement_threshold).toFixed(2)}%`]
    : [];
}

/*
 * Shared: what stops a milestone by its type. Training must have commenced for a commencement milestone; a mid-course one needs
 * the course dates; a placement one must reach its threshold. The verifications are those the Annexure's rules ask for.
 */
export function typeBlockers(rules: AnnexureRules, m: MilestoneTerms, ctx: EligibilityContext): string[] {
  const out: string[] = [];
  if (m.eligibility_type === 'MID_COURSE' && (!ctx.batch.start_date || !ctx.batch.end_date))
    out.push('The course duration is not available (start and end dates are needed)');
  out.push(...verificationBlockers(neededKinds(rules, m, ctx.verify), m, ctx));
  if (m.eligibility_type === 'COMMENCEMENT') {
    const v = ctx.verifications.get('COMMENCEMENT');
    if (v && v.event_date > ctx.today) out.push(`Training commences on ${displayDate(v.event_date)}`);
  }
  if (m.eligibility_type === 'PLACEMENT') out.push(...placementBlockers(m, ctx));
  return out;
}

/* Shared structure checks, by the Annexure's own rules: allowed types, what comes first, the placement milestone, its dates. */
export function structureProblems(label: string, rules: AnnexureRules, items: MilestoneTerms[]): string[] {
  const out: string[] = [];
  for (const i of items) {
    if (!(i.eligibility_type in rules.milestone_types)) out.push(`${i.code}: the condition type "${TYPE_LABEL[i.eligibility_type]}" is not used by ${label}`);
    if (i.eligibility_type === 'MID_COURSE' && !['PERCENT_OF_DURATION', 'DAYS_FROM_START', 'FIXED_DATE'].includes(i.date_method))
      out.push(`${i.code}: the mid-course date must be a % of the duration, a number of days from the start, or a fixed date`);
  }
  const ordered = [...items].sort((a, b) => a.sequence - b.sequence);
  const first = ordered[0];
  if (rules.first_milestone && first && first.eligibility_type !== rules.first_milestone && first.eligibility_type !== 'CUSTOM')
    out.push(`${label} starts with the ${TYPE_LABEL[rules.first_milestone]} milestone`);
  if (rules.placement_last) {
    const placements = items.filter((i) => i.eligibility_type === 'PLACEMENT');
    if (placements.length > 1) out.push(`${label} can have only one placement milestone`);
    if (placements.length === 1 && ordered[ordered.length - 1]!.eligibility_type !== 'PLACEMENT') out.push('The placement milestone must be the last one');
  }
  return out;
}

/* Shared: an invoice text in the configured wording, from the batch's own terms. */
export const describeWith = (format: string, d: DescriptionInput): string =>
  renderDescription(format, {
    PROGRAM: d.program,
    COURSE: d.course,
    BATCH: d.batch,
    CENTRE: d.centre,
    ANNEXURE: d.annexure,
    MILESTONE_NO: String(d.milestone.sequence),
    MILESTONE_CODE: d.milestone.code,
    MILESTONE: d.milestone.name,
    MILESTONE_DESCRIPTION: d.milestone.description,
    PERCENTAGE: dec(d.milestone.percentage).toString(),
    DURATION: d.duration,
  });

/*
 * Shared arithmetic of PRD §7.5: Milestone amount = invoice quantity × value per student × milestone % / 100, with the
 * milestone's own quantity (BR-17) and the batch's snapshot terms. Each Annexure service checks the milestone is one of its own
 * types before using it, so a milestone can never be invoiced by the other Annexure's service.
 */
export function milestoneLine(label: string, rules: AnnexureRules, i: LineInput): InvoiceLine {
  if (!(i.milestone.eligibility_type in rules.milestone_types))
    throw new Error(`${label} does not invoice ${i.milestone.eligibility_type} milestones`);
  if (!(i.quantity > 0)) throw new Error('The invoice quantity must be more than 0');
  return {
    description: i.description,
    quantity: i.quantity,
    unit_price: money(i.financial.fee_per_student),
    pricing_method: i.financial.pricing_method,
    billing_units: i.financial.billing_units,
    percentage: dec(i.milestone.percentage).toFixed(2),
    gross: percentOf(valuePerStudent(i.financial).times(i.quantity), i.milestone.percentage),
  };
}

export const durationText = (value: number | null, unit: string | null): string | null =>
  value && unit ? `${value} ${unit.toLowerCase().replace(/s$/, value === 1 ? '' : 's')}` : null;
