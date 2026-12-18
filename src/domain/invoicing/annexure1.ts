import { displayDate } from '../../lib/format';
import type { EligibilityContext, MilestoneTerms } from '../milestones/types';
import { milestoneLine, neededKinds, placementBlockers, structureProblems, verificationBlockers, type AnnexureWorkflow, type LineInput } from './workflow';

/*
 * Annexure 1 invoice-generation service (PRD §6.2, §7.3): training commencement → course completion & certification →
 * job / placement. Its own rules:
 * - Commencement: the batch must be approved and training must actually have commenced (the approved commencement date has
 *   passed), with the commencement verification.
 * - Completion & certification: BOTH the completion and the certification verifications.
 * - Placement: the approved placement % must reach this Annexure's own threshold (75% by default, from the Annexure-I bid);
 *   until then the final milestone stays disabled.
 * Percentages, names, dates, thresholds and documents come from the Annexure 1 configuration, never from this file.
 */
export const annexure1: AnnexureWorkflow = {
  key: 'ANNEXURE_1',
  label: 'Annexure 1',
  eligibilityTypes: {
    COMMENCEMENT: ['COMMENCEMENT'],
    COMPLETION_CERTIFICATION: ['COMPLETION', 'CERTIFICATION'],
    PLACEMENT: ['PLACEMENT'],
    CUSTOM: [],
  },

  validateSet(items: MilestoneTerms[]): string[] {
    const out = structureProblems(this, items);
    const first = [...items].sort((a, b) => a.sequence - b.sequence)[0];
    if (first && first.eligibility_type !== 'COMMENCEMENT' && first.eligibility_type !== 'CUSTOM')
      out.push('Annexure 1 starts with the training commencement milestone');
    return out;
  },

  conditionBlockers(m: MilestoneTerms, ctx: EligibilityContext): string[] {
    const out = verificationBlockers(neededKinds(this, m), m, ctx);
    if (m.eligibility_type === 'COMMENCEMENT') {
      const v = ctx.verifications.get('COMMENCEMENT');
      if (v && v.event_date > ctx.today) out.push(`Training commences on ${displayDate(v.event_date)}`);
    }
    if (m.eligibility_type === 'PLACEMENT') out.push(...placementBlockers(m, ctx));
    return out;
  },

  describe: (d) =>
    [d.program, d.course, `Batch ${d.batch}`, d.annexure, `Milestone ${d.milestone.sequence} (${d.milestone.name})`]
      .concat(d.duration ? [`Duration ${d.duration}`] : [])
      .join(' – '),

  /* Annexure 1: the milestone's own share of the batch's value, on the milestone's own quantity. */
  invoiceLine(i: LineInput) {
    return milestoneLine(this, i);
  },
};
