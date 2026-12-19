import type { AnnexureRules } from './rules';
import { describeWith, milestoneLine, structureProblems, typeBlockers, type AnnexureWorkflow } from './workflow';

/*
 * Annexure 2 invoice-generation service (PRD §6.3, §7.4): mid-course → course completion → assessment → job / placement.
 * Its rules are its own configuration (Annexure types); these are the defaults it starts with:
 * - Mid-course: the course duration must be known (the batch's start and end dates), the configured mid-course point must be
 *   reached (the engine's expected date), and the mid-course verification approved.
 * - Completion and assessment: each its own verification.
 * - Placement last: this Annexure's own threshold, configured independently of Annexure 1 (PRD §6.3 "do not automatically
 *   apply the Annexure 1 threshold"); 75% by default from clause 5 of the Annexure-II bid (OPEN_QUESTIONS Q-14).
 * Percentages, names, dates, thresholds and documents come from the Annexure 2 milestone configuration, never from this file.
 */
export const ANNEXURE_2_RULES: AnnexureRules = {
  milestone_types: {
    MID_COURSE: ['MID_COURSE'],
    COMPLETION: ['COMPLETION'],
    ASSESSMENT: ['ASSESSMENT'],
    PLACEMENT: ['PLACEMENT'],
    CUSTOM: [],
  },
  first_milestone: null,
  placement_last: true,
};

export const annexure2 = (rules: AnnexureRules = ANNEXURE_2_RULES, label = 'Annexure 2'): AnnexureWorkflow => ({
  key: 'ANNEXURE_2',
  label,
  rules,
  validateSet: (items) => structureProblems(label, rules, items),
  conditionBlockers: (m, ctx) => typeBlockers(rules, m, ctx),
  describe: describeWith,
  /* Annexure 2: the milestone's own share of the batch's value, on the milestone's own quantity. */
  invoiceLine: (i) => milestoneLine(label, rules, i),
});
