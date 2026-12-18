import { addDays } from '../../lib/dates';
import { displayDate } from '../../lib/format';
import { dec } from '../../lib/money';
import type { MilestoneStatus } from './types';

/*
 * The status of a batch milestone (PRD §8.4, §12.5), the same for every Annexure:
 *
 *   an active invoice exists   → Paid (all received) · Overdue (outstanding after the due date) · Partially Paid · Generated
 *   marked not eligible        → Not Eligible (never a receivable, BR-26)
 *   batch cancelled            → Cancelled (no new invoices, BR-27)
 *   expected date unknown / beyond the upcoming window → Not Due;  within it → Upcoming;  reached → Due
 *
 * Generate Invoice is allowed only when Due and nothing blocks it (`blockers`, from the common checks and the Annexure
 * service's own conditions).
 */
export interface InvoiceSummary {
  total: string;
  received: string;
  due_date: string;
}

export interface StatusInput {
  today: string;
  upcomingWindowDays: number;
  batchStatus: string;
  expectedDate: string | null;
  notEligible: boolean;
  invoice: InvoiceSummary | null;
  blockers: string[];
}

export interface StatusResult {
  status: MilestoneStatus;
  canGenerate: boolean;
  blockers: string[];
}

export function deriveStatus(i: StatusInput): StatusResult {
  if (i.invoice) {
    const outstanding = dec(i.invoice.total).minus(i.invoice.received);
    const status: MilestoneStatus = outstanding.lte(0)
      ? 'PAID'
      : i.today > i.invoice.due_date
        ? 'OVERDUE'
        : dec(i.invoice.received).gt(0)
          ? 'PARTIALLY_PAID'
          : 'GENERATED';
    return { status, canGenerate: false, blockers: [] };
  }
  if (i.notEligible) return { status: 'NOT_ELIGIBLE', canGenerate: false, blockers: i.blockers };
  if (i.batchStatus === 'CANCELLED') return { status: 'CANCELLED', canGenerate: false, blockers: ['The batch is cancelled'] };
  if (!i.expectedDate) return { status: 'NOT_DUE', canGenerate: false, blockers: ['The expected date cannot be calculated yet', ...i.blockers] };
  if (i.expectedDate > addDays(i.today, i.upcomingWindowDays)) return { status: 'NOT_DUE', canGenerate: false, blockers: i.blockers };
  if (i.expectedDate > i.today) return { status: 'UPCOMING', canGenerate: false, blockers: i.blockers };
  return { status: 'DUE', canGenerate: i.blockers.length === 0, blockers: i.blockers };
}

/* The checks every Annexure shares (PRD §8.5 items 1, 5, 6, 9). */
export function commonBlockers(i: { batchStatus: string; expectedDate: string | null; today: string; invoiceQuantity: number }): string[] {
  const out: string[] = [];
  if (i.batchStatus !== 'APPROVED' && i.batchStatus !== 'CANCELLED') out.push('The batch is not approved');
  if (i.expectedDate && i.expectedDate > i.today) out.push(`Not due before ${displayDate(i.expectedDate)}`);
  if (!(i.invoiceQuantity > 0)) out.push('The invoice quantity must be more than 0');
  return out;
}
