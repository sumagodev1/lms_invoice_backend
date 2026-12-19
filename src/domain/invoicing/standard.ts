import type { AnnexureRules } from './rules';
import { describeWith, milestoneLine, structureProblems, typeBlockers, type AnnexureWorkflow } from './workflow';

/*
 * The invoice-generation service of every Annexure a user adds (OPEN_QUESTIONS Q-46): it knows no milestones of its own and
 * works by what is configured alone. A new Annexure starts with every milestone type, each with the verifications it has in
 * Annexure 1 or 2; a type without any is due on its date alone.
 */
export const STANDARD_RULES: AnnexureRules = {
  milestone_types: {
    COMMENCEMENT: ['COMMENCEMENT'],
    MID_COURSE: ['MID_COURSE'],
    COMPLETION: ['COMPLETION'],
    COMPLETION_CERTIFICATION: ['COMPLETION', 'CERTIFICATION'],
    ASSESSMENT: ['ASSESSMENT'],
    PLACEMENT: ['PLACEMENT'],
    CUSTOM: [],
  },
  first_milestone: null,
  placement_last: false,
};

export const standard = (rules: AnnexureRules = STANDARD_RULES, label = 'This Annexure'): AnnexureWorkflow => ({
  key: 'STANDARD',
  label,
  rules,
  validateSet: (items) => structureProblems(label, rules, items),
  conditionBlockers: (m, ctx) => typeBlockers(rules, m, ctx),
  describe: describeWith,
  invoiceLine: (i) => milestoneLine(label, rules, i),
});
