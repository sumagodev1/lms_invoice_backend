import { dec, money, percentOf, type Amount, type Dec } from '../../lib/money';
import { valuePerStudent, type RateTerms } from './calculation';
import {
  KIND_LABEL,
  type EligibilityContext,
  type EligibilityType,
  type MilestoneTerms,
  type VerificationKind,
} from '../milestones/types';

/*
 * What an Annexure's invoice-generation service provides (PRD §7.6). Each Annexure has its own service
 * (annexure1.ts, annexure2.ts) with its own milestone types, structure rules, eligibility conditions and invoice texts; they
 * share only the helpers below (verification and placement checks) and the common services (numbering, PDF, payments, audit).
 */
export interface AnnexureWorkflow {
  readonly key: 'ANNEXURE_1' | 'ANNEXURE_2';
  readonly label: string;
  /* The eligibility types this Annexure uses, each with the verifications it always needs. */
  readonly eligibilityTypes: Partial<Record<EligibilityType, readonly VerificationKind[]>>;
  /* Annexure-specific rules a milestone set must meet before it can be activated. */
  validateSet(items: MilestoneTerms[]): string[];
  /* What still stops invoicing this milestone, by this Annexure's conditions. */
  conditionBlockers(m: MilestoneTerms, ctx: EligibilityContext): string[];
  /* The invoice's description of service (PRD §10.5). */
  describe(d: { program: string; course: string; batch: string; annexure: string; milestone: MilestoneTerms; duration: string | null }): string;
  /* The invoice line of a milestone (PRD §7.5): this Annexure's milestone, percentage and the batch's own terms. */
  invoiceLine(i: LineInput): InvoiceLine;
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

/* The verifications a milestone needs: those its type always needs, plus those its configuration adds. */
export function neededKinds(w: AnnexureWorkflow, m: MilestoneTerms): VerificationKind[] {
  return [...new Set([...(w.eligibilityTypes[m.eligibility_type] ?? []), ...m.required_verifications])];
}

/* Shared: each needed verification approved (or only submitted, when the milestone needs no approval), with its documents. */
export function verificationBlockers(kinds: VerificationKind[], m: MilestoneTerms, ctx: EligibilityContext): string[] {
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

/* Shared structure checks used by both Annexures: allowed types, one placement milestone and it comes last. */
export function structureProblems(w: AnnexureWorkflow, items: MilestoneTerms[]): string[] {
  const out: string[] = [];
  for (const i of items)
    if (!(i.eligibility_type in w.eligibilityTypes))
      out.push(`${i.code}: the eligibility type ${i.eligibility_type} is not used by ${w.label}`);
  const placements = items.filter((i) => i.eligibility_type === 'PLACEMENT');
  if (placements.length > 1) out.push(`${w.label} can have only one placement milestone`);
  const last = [...items].sort((a, b) => b.sequence - a.sequence)[0];
  if (placements.length === 1 && last && last.eligibility_type !== 'PLACEMENT') out.push('The placement milestone must be the last one');
  return out;
}

/*
 * Shared arithmetic of PRD §7.5: Milestone amount = invoice quantity × value per student × milestone % / 100, with the
 * milestone's own quantity (BR-17) and the batch's snapshot terms. Each Annexure service checks the milestone is one of its own
 * types before using it, so a milestone can never be invoiced by the other Annexure's service.
 */
export function milestoneLine(w: AnnexureWorkflow, i: LineInput): InvoiceLine {
  if (!(i.milestone.eligibility_type in w.eligibilityTypes))
    throw new Error(`${w.label} does not invoice ${i.milestone.eligibility_type} milestones`);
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
