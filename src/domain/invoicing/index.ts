import { annexure1 } from './annexure1';
import { annexure2 } from './annexure2';
import type { AnnexureWorkflow } from './workflow';

/* The Annexure service of a batch, chosen by its Annexure type's `workflow` (PRD §7.1: identified automatically). */
const WORKFLOWS: Record<AnnexureWorkflow['key'], AnnexureWorkflow> = { ANNEXURE_1: annexure1, ANNEXURE_2: annexure2 };

export function workflowOf(key: string): AnnexureWorkflow {
  const w = WORKFLOWS[key as AnnexureWorkflow['key']];
  if (!w) throw new Error(`Unknown Annexure workflow: ${key}`);
  return w;
}

export const WORKFLOW_KEYS = Object.keys(WORKFLOWS) as AnnexureWorkflow['key'][];
