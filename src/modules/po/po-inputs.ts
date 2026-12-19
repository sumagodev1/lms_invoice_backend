import { one, rows, type Db } from '../../db/database';
import type { Terms } from '../../domain/milestones/engine';
import type { PoBatch, PoMilestone } from '../../domain/po';
import { AppError } from '../../http/errors';

/*
 * What a PO of a batch is made from: the batch (approved), its latest financial terms snapshot and its milestones. Used to
 * generate a PO and to preview a template with a real batch.
 */
export async function poInputs(db: Db, batchId: string, lock = false) {
  const b = await one<PoBatch & { status: string; annexure_type_id: string; program_id: string }>(
    `SELECT id, name, (SELECT ce.name FROM centres ce WHERE ce.id = batches.centre_id) AS centre_name, external_id, client_po_number, batch_quantity, approved_quantity, start_date, end_date, status, annexure_type_id,
            program_id
     FROM batches WHERE id = $1 AND deleted_at IS NULL${lock ? ' FOR UPDATE' : ''}`,
    [batchId],
    db,
  );
  if (!b) throw AppError.notFound('Batch not found');
  if (b.status === 'CANCELLED') throw AppError.state('The batch is cancelled: no PO can be generated for it.');
  if (b.status !== 'APPROVED') throw AppError.state('Approve the batch before generating its PO.');
  const snap = await one<{ id: string; revision: number; terms: Terms }>(
    'SELECT id, revision, terms FROM batch_financial_snapshots WHERE batch_id = $1 ORDER BY revision DESC LIMIT 1',
    [batchId],
    db,
  );
  if (!snap)
    throw AppError.state(
      'The batch has no financial terms yet: an active financial configuration and milestone configuration must apply on its start date.',
    );
  const milestones = await rows<PoMilestone>(
    'SELECT sequence, code, name, percentage::text, expected_date FROM batch_milestones WHERE batch_id = $1 ORDER BY sequence',
    [batchId],
    db,
  );
  const { status: _s, annexure_type_id, program_id, ...batch } = b;
  return { batch, terms: snap.terms, revision: snap.revision, snapshotId: snap.id, annexureTypeId: annexure_type_id, programId: program_id, milestones };
}
