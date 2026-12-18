import type { EligibilityContext, MilestoneTerms } from '../milestones/types';
import { milestoneLine, neededKinds, placementBlockers, structureProblems, verificationBlockers, type AnnexureWorkflow, type LineInput } from './workflow';

/*
 * Annexure 2 invoice-generation service (PRD §6.3, §7.4): mid-course → course completion → assessment → job / placement.
 * Its own rules:
 * - Mid-course: the course duration must be known (the batch's start and end dates), the configured mid-course point must be
 *   reached (the engine's expected date), and the mid-course verification approved.
 * - Completion and assessment: each its own verification.
 * - Placement: this Annexure's own threshold, configured independently of Annexure 1 (PRD §6.3 "do not automatically apply the
 *   Annexure 1 threshold"); 75% by default from clause 5 of the Annexure-II bid (OPEN_QUESTIONS Q-14).
 * Percentages, names, dates, thresholds and documents come from the Annexure 2 configuration, never from this file.
 */
export const annexure2: AnnexureWorkflow = {
  key: 'ANNEXURE_2',
  label: 'Annexure 2',
  eligibilityTypes: {
    MID_COURSE: ['MID_COURSE'],
    COMPLETION: ['COMPLETION'],
    ASSESSMENT: ['ASSESSMENT'],
    PLACEMENT: ['PLACEMENT'],
    CUSTOM: [],
  },

  validateSet(items: MilestoneTerms[]): string[] {
    const out = structureProblems(this, items);
    for (const i of items)
      if (i.eligibility_type === 'MID_COURSE' && !['PERCENT_OF_DURATION', 'DAYS_FROM_START', 'FIXED_DATE'].includes(i.date_method))
        out.push(`${i.code}: the mid-course date must be a % of the duration, a number of days from the start, or a fixed date`);
    return out;
  },

  conditionBlockers(m: MilestoneTerms, ctx: EligibilityContext): string[] {
    const out: string[] = [];
    if (m.eligibility_type === 'MID_COURSE' && (!ctx.batch.start_date || !ctx.batch.end_date))
      out.push('The course duration is not available (start and end dates are needed)');
    out.push(...verificationBlockers(neededKinds(this, m), m, ctx));
    if (m.eligibility_type === 'PLACEMENT') out.push(...placementBlockers(m, ctx));
    return out;
  },

  describe: (d) =>
    [d.program, d.course, `Batch ${d.batch}`, d.annexure, `Milestone ${d.milestone.sequence} (${d.milestone.name})`]
      .concat(d.duration ? [`Duration ${d.duration}`] : [])
      .join(' – '),

  /* Annexure 2: the milestone's own share of the batch's value, on the milestone's own quantity. */
  invoiceLine(i: LineInput) {
    return milestoneLine(this, i);
  },
};
