import type { EligibilityType, VerificationKind } from '../milestones/types';

/*
 * What an authorised user configures of an Annexure, next to its milestones (PRD §7.1, OPEN_QUESTIONS Q-42): which milestone
 * types it uses, and the rules on their order. Kept on the Annexure type; a batch
 * takes a copy into its snapshot, so a later change never reaches a batch whose financial workflow has started (§7.2).
 * Each Annexure service has its own default, used for batches whose snapshot is older than these rules.
 */
export interface AnnexureRules {
  /* The types it uses. The list of each may name PLACEMENT; other kinds, from before, ask for nothing any more (Q-68). */
  milestone_types: Partial<Record<EligibilityType, VerificationKind[]>>;
  /* The type of the first milestone (a custom one may also come first); null: any. */
  first_milestone: EligibilityType | null;
  /* There is at most one placement milestone, and it is the last one. */
  placement_last: boolean;
}

/* The rules without the kinds that are not verified any more: rules saved before still name them. */
export const placementOnly = (r: AnnexureRules): AnnexureRules => ({
  ...r,
  milestone_types: Object.fromEntries(Object.entries(r.milestone_types).map(([type, kinds]) => [type, (kinds ?? []).filter((k) => k === 'PLACEMENT')])),
});

/* An Annexure as its service needs it: from the Annexure type, or from a batch's snapshot. */
export interface AnnexureSource {
  workflow: string;
  name?: string;
  rules?: AnnexureRules | null;
}

/*
 * The description of service on the invoice (PRD §10.5): text with the placeholders below. A part between two dashes whose
 * placeholder has no value (a course without a duration, a batch without a centre) is left out.
 */
export const DESCRIPTION_FIELDS = {
  PROGRAM: 'Program',
  COURSE: 'Course',
  BATCH: 'Batch',
  CENTRE: 'Centre',
  ANNEXURE: 'Annexure',
  MILESTONE_NO: 'Number of the milestone',
  MILESTONE_CODE: 'Code of the milestone',
  MILESTONE: 'Name of the milestone',
  MILESTONE_DESCRIPTION: 'Description of the milestone',
  PERCENTAGE: 'Share of the fee (%)',
  DURATION: 'Course duration',
  INSTALMENT: 'Which instalment: 1st, 2nd',
  CONDITION: 'What makes it payable: commencement, completion',
} as const;
export type DescriptionField = keyof typeof DESCRIPTION_FIELDS;

const TOKEN = /\{([A-Z_]+)\}/g;
/* Those that may have no value. */
const MAY_BE_EMPTY = ['CENTRE', 'MILESTONE_DESCRIPTION', 'DURATION'];

/*
 * The basis printed under the amounts (the sample of 2026-12-21), with these placeholders. All of them always have a value.
 */
export const BASIS_FIELDS = {
  PERCENTAGE: 'Share of the fee (%)',
  BATCH: 'Batch',
  QUANTITY: 'Number of students',
  RATE: 'Rate excluding GST',
  RATE_WITH_GST: 'Rate including GST',
  UNIT: 'What the rate is for: candidate, month or day',
  MILESTONE: 'Name of the milestone',
  ANNEXURE: 'Annexure',
  COURSE: 'Course',
  PROGRAM: 'Program',
} as const;
export type BasisField = keyof typeof BASIS_FIELDS;

export function basisProblem(format: string): string | null {
  const unknown = [...format.matchAll(TOKEN)].map((m) => m[1]!).find((n) => !(n in BASIS_FIELDS));
  if (unknown) return `{${unknown}} is not known. Use ${Object.keys(BASIS_FIELDS).map((k) => `{${k}}`).join(' ')}`;
  if (/[{}]/.test(format.replace(TOKEN, ''))) return 'Write each placeholder in capital letters between { and }, such as {BATCH}';
  return null;
}
export const renderBasis = (format: string, values: Record<BasisField, string>): string => format.replace(TOKEN, (_m, n: BasisField) => values[n]).trim();

export function descriptionProblem(format: string): string | null {
  const names = [...format.matchAll(TOKEN)].map((m) => m[1]!);
  const unknown = names.find((n) => !(n in DESCRIPTION_FIELDS));
  if (unknown) return `{${unknown}} is not known. Use ${Object.keys(DESCRIPTION_FIELDS).map((k) => `{${k}}`).join(' ')}`;
  if (/[{}]/.test(format.replace(TOKEN, ''))) return 'Write each placeholder in capital letters between { and }, such as {BATCH}';
  if (!names.length) return 'Use at least one placeholder, such as {BATCH}; otherwise every invoice says the same';
  if (names.every((n) => MAY_BE_EMPTY.includes(n))) return 'Use at least one placeholder that always has a value, such as {BATCH}';
  return null;
}

export function renderDescription(format: string, values: Record<DescriptionField, string | null>): string {
  const pieces = format.split(/(\s+[–—-]\s+)/);
  let out = '';
  for (let i = 0; i < pieces.length; i += 2) {
    const names = [...pieces[i]!.matchAll(TOKEN)].map((m) => m[1] as DescriptionField);
    if (names.length && names.some((n) => !values[n]?.trim())) continue;
    const part = pieces[i]!.replace(TOKEN, (_m, n: DescriptionField) => values[n]!);
    out += (out && i > 0 ? pieces[i - 1]! : '') + part;
  }
  return out.trim();
}
