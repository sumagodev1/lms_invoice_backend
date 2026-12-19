import { annexure1 } from './annexure1';
import { annexure2 } from './annexure2';
import { standard } from './standard';
import type { AnnexureRules, AnnexureSource } from './rules';
import type { AnnexureWorkflow } from './workflow';

/*
 * The Annexure service of a batch, chosen by its Annexure type's `workflow` (PRD §7.1: identified automatically), working by
 * the rules given with it: those of the batch's snapshot, or of the Annexure type as configured now.
 */
const WORKFLOWS: Record<AnnexureWorkflow['key'], (rules?: AnnexureRules, label?: string) => AnnexureWorkflow> = { ANNEXURE_1: annexure1, ANNEXURE_2: annexure2, STANDARD: standard };

export function workflowOf(a: AnnexureSource): AnnexureWorkflow {
  const make = WORKFLOWS[a.workflow as AnnexureWorkflow['key']];
  if (!make) throw new Error(`Unknown Annexure workflow: ${a.workflow}`);
  return make(a.rules ?? undefined, a.name);
}
