import type { AnnexureRules } from './rules';
import { describeWith, milestoneLine, structureProblems, typeBlockers, type AnnexureWorkflow } from './workflow';

/*
 * Annexure 1 invoice-generation service (PRD §6.2, §7.3): training commencement → course completion & certification →
 * job / placement. Its rules are its own configuration (Annexure types); these are the defaults it starts with:
 * - Commencement first, with the commencement verification; training must actually have commenced.
 * - Completion & certification: BOTH the completion and the certification verifications.
 * - Placement last: the approved placement % must reach this Annexure's own threshold (75% by default, from the Annexure-I
 *   bid); until then the final milestone stays disabled.
 * Percentages, names, dates, thresholds and documents come from the Annexure 1 milestone configuration, never from this file.
 */
export const ANNEXURE_1_RULES: AnnexureRules = {
  milestone_types: {
    COMMENCEMENT: ['COMMENCEMENT'],
    COMPLETION_CERTIFICATION: ['COMPLETION', 'CERTIFICATION'],
    PLACEMENT: ['PLACEMENT'],
    CUSTOM: [],
  },
  first_milestone: 'COMMENCEMENT',
  placement_last: true,
};

export const annexure1 = (rules: AnnexureRules = ANNEXURE_1_RULES, label = 'Annexure 1'): AnnexureWorkflow => ({
  key: 'ANNEXURE_1',
  label,
  rules,
  validateSet: (items) => structureProblems(label, rules, items),
  conditionBlockers: (m, ctx) => typeBlockers(rules, m, ctx),
  describe: describeWith,
  /* Annexure 1: the milestone's own share of the batch's value, on the milestone's own quantity. */
  invoiceLine: (i) => milestoneLine(label, rules, i),
});
