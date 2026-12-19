import { one, rows, transaction } from '../../db/database';
import { lockBatchOf } from '../../domain/locks';
import { refreshBatch } from '../../domain/milestones/engine';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { audit } from '../../lib/audit';

/*
 * A batch's milestones (PRD §19): read, and marked Not Eligible / eligible again by hand, with a reason (BR-08: a milestone
 * whose condition will never be met is not a receivable). A milestone that already has an invoice keeps its status here; its
 * invoice is cancelled through the invoice workflow (Phase 4).
 */
export const batchMilestonesService = {
  list: (batchId: string) =>
    rows(
      `SELECT m.id, m.sequence, m.code, m.name, m.percentage::text, m.eligibility_type, m.eligibility_condition, m.date_method,
              m.date_value::text, m.fixed_date, m.expected_date, m.required_verifications, m.required_documents, m.requires_approval,
              m.placement_threshold::text, m.not_payable_after_days, m.payment_terms_days, m.invoice_quantity, m.invoice_quantity_source,
              m.status, m.can_generate, m.blockers, m.not_eligible, m.not_eligible_reason, m.not_eligible_at, u.name AS not_eligible_by_name,
              m.status_refreshed_at
       FROM batch_milestones m LEFT JOIN users u ON u.id = m.not_eligible_by WHERE m.batch_id = $1 ORDER BY m.sequence`,
      [batchId],
    ),

  setNotEligible(who: By, id: string, notEligible: boolean, reason: string) {
    return transaction(async (tx) => {
      await lockBatchOf(tx, 'batch_milestones', id);
      const m = await one<{ batch_id: string; status: string; not_eligible: boolean; not_eligible_reason: string | null }>(
        'SELECT batch_id, status, not_eligible, not_eligible_reason FROM batch_milestones WHERE id = $1 FOR UPDATE',
        [id],
        tx,
      );
      if (!m) throw AppError.notFound('Milestone not found');
      if (['GENERATED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'].includes(m.status))
        throw AppError.state('This milestone has an invoice. Cancel the invoice first.');
      if (m.status === 'CANCELLED') throw AppError.state('The batch is cancelled.');
      if (m.not_eligible === notEligible)
        throw AppError.state(notEligible ? 'The milestone is already Not Eligible.' : 'The milestone is not marked Not Eligible.');
      const left = await one<{ left: boolean }>(
        `SELECT NOT EXISTS (SELECT 1 FROM jsonb_array_elements(s.terms->'milestones') x WHERE (x->>'sequence')::int = m.sequence) AS left
         FROM batch_milestones m JOIN batch_financial_snapshots s ON s.batch_id = m.batch_id WHERE m.id = $1 ORDER BY s.revision DESC LIMIT 1`,
        [id],
        tx,
      );
      if (left?.left) throw AppError.state('This milestone is no longer part of the terms of the batch.');
      await tx.query(
        notEligible
          ? 'UPDATE batch_milestones SET not_eligible = true, not_eligible_reason = $2, not_eligible_at = now(), not_eligible_by = $3, updated_at = now(), updated_by = $3 WHERE id = $1'
          : 'UPDATE batch_milestones SET not_eligible = false, not_eligible_reason = NULL, not_eligible_at = NULL, not_eligible_by = NULL, updated_at = now(), updated_by = $2 WHERE id = $1',
        notEligible ? [id, reason, who.id] : [id, who.id],
      );
      await audit(tx, who, {
        action: notEligible ? 'milestone.not_eligible' : 'milestone.eligible_again',
        entity: 'batch_milestone',
        recordId: id,
        before: { not_eligible: m.not_eligible, reason: m.not_eligible_reason },
        after: { not_eligible: notEligible },
        reason,
      });
      await refreshBatch(tx, m.batch_id);
      return (await rows('SELECT id, status, can_generate, blockers, not_eligible, not_eligible_reason FROM batch_milestones WHERE id = $1', [id], tx))[0];
    });
  },
};
