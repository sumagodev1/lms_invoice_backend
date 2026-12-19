import { json, one, rows, transaction, type Db } from '../../db/database';
import { workflowOf } from '../../domain/invoicing';
import type { AnnexureSource } from '../../domain/invoicing/rules';
import { neededKinds } from '../../domain/invoicing/workflow';
import { lockBatchOf } from '../../domain/locks';
import { refreshBatch } from '../../domain/milestones/engine';
import { KIND_LABEL, type MilestoneTerms, type VerificationKind } from '../../domain/milestones/types';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { audit } from '../../lib/audit';
import { today } from '../../lib/dates';
import { percentage } from '../../lib/money';
import { ACCEPTED, readFile, removeFile, saveFile, sniff } from '../../lib/storage';
import { getSettings } from '../settings/settings';

/*
 * Milestone verifications (PRD §19, §6): a user submits that something happened (commencement, completion, assessment,
 * placement, …) with its date and evidence; a user with the approve permission approves or rejects it. Each change refreshes
 * the batch's milestones, which is what turns Generate Invoice on or off.
 *
 * Placement % = (employed + self-employed − counted in both) ÷ successful candidates × 100, rounded half-up to 2 places (§6.2).
 */
export interface PlacementInput {
  successful_candidates: number;
  employed: number;
  self_employed: number;
  in_both: number;
}

export interface VerificationInput {
  kind: VerificationKind;
  event_date: string;
  remarks?: string | null;
  placement?: PlacementInput;
}

const SELECT = `SELECT v.id, v.batch_id, v.kind, v.status, v.event_date, v.details, v.remarks, v.submitted_at, su.name AS submitted_by_name,
    v.submitted_by, v.decided_at, du.name AS decided_by_name, v.decision_reason,
    CASE WHEN p.verification_id IS NULL THEN NULL ELSE json_build_object('successful_candidates', p.successful_candidates,
      'employed', p.employed, 'self_employed', p.self_employed, 'in_both', p.in_both,
      'placed', p.employed + p.self_employed - p.in_both, 'placement_percentage', p.placement_percentage::text) END AS placement,
    coalesce((SELECT json_agg(json_build_object('id', d.id, 'kind', d.kind, 'file_name', d.file_name, 'mime_type', d.mime_type,
        'size_bytes', d.size_bytes, 'uploaded_at', d.uploaded_at) ORDER BY d.uploaded_at)
      FROM documents d WHERE d.owner_type = 'VERIFICATION' AND d.owner_id = v.id AND d.deleted_at IS NULL), '[]') AS documents
  FROM milestone_verifications v
  JOIN users su ON su.id = v.submitted_by
  LEFT JOIN users du ON du.id = v.decided_by
  LEFT JOIN placement_verifications p ON p.verification_id = v.id`;

export const placementPercentage = (p: PlacementInput): string =>
  percentage(p.employed + p.self_employed - p.in_both, p.successful_candidates);

async function get(id: string, db?: Db) {
  const v = await one<{ id: string; batch_id: string; kind: VerificationKind; status: string; submitted_by: string }>(
    `${SELECT} WHERE v.id = $1`,
    [id],
    db,
  );
  if (!v) throw AppError.notFound('Verification not found');
  return v;
}

/* The issued invoices of a batch that were issued on a verification of this kind: such a verification stays. */
async function invoicesRelyingOn(db: Db, batchId: string, kind: VerificationKind): Promise<string[]> {
  const list = await rows<{ invoice_number: string; annexure: AnnexureSource } & Pick<MilestoneTerms, 'eligibility_type' | 'required_verifications'>>(
    `SELECT i.invoice_number, s.terms->'annexure' AS annexure, m.eligibility_type, m.required_verifications
     FROM invoices i JOIN batch_milestones m ON m.id = i.milestone_id JOIN batch_financial_snapshots s ON s.id = i.snapshot_id
     WHERE i.batch_id = $1 AND i.status = 'ISSUED'`,
    [batchId],
    db,
  );
  return list.filter((x) => neededKinds(workflowOf(x.annexure).rules, x, true).includes(kind)).map((x) => x.invoice_number);
}

const lockVerification = async (db: Db, id: string) => {
  await lockBatchOf(db, 'milestone_verifications', id);
  const v = await one<{ id: string; batch_id: string; kind: VerificationKind; status: string; submitted_by: string }>(
    'SELECT id, batch_id, kind, status, submitted_by FROM milestone_verifications WHERE id = $1 FOR UPDATE',
    [id],
    db,
  );
  if (!v) throw AppError.notFound('Verification not found');
  return v;
};

function placementErrors(p: PlacementInput | undefined, batchQuantity: number): { field: string; message: string }[] {
  if (!p) return [{ field: 'body.placement', message: 'Enter the placement figures' }];
  const out: { field: string; message: string }[] = [];
  if (p.successful_candidates > batchQuantity)
    out.push({ field: 'body.placement.successful_candidates', message: `Successful candidates cannot be more than the batch quantity (${batchQuantity})` });
  if (p.in_both > p.employed || p.in_both > p.self_employed)
    out.push({ field: 'body.placement.in_both', message: 'Candidates counted in both cannot be more than the employed or the self-employed' });
  if (p.employed + p.self_employed - p.in_both > p.successful_candidates)
    out.push({ field: 'body.placement', message: 'Placed candidates cannot be more than the successful candidates' });
  return out;
}

export const verificationsService = {
  list: (batchId: string) => rows(`${SELECT} WHERE v.batch_id = $1 ORDER BY v.submitted_at DESC`, [batchId]),

  get: (id: string) => get(id),

  submit(who: By, batchId: string, body: VerificationInput) {
    return transaction(async (tx) => {
      const b = await one<{ status: string; batch_quantity: number | null }>(
        'SELECT status, batch_quantity FROM batches WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [batchId],
        tx,
      );
      if (!b) throw AppError.notFound('Batch not found');
      if (b.status !== 'APPROVED') throw AppError.state('Verifications are recorded for approved batches only.');
      const errors: { field: string; message: string }[] = [];
      if (body.event_date > today()) errors.push({ field: 'body.event_date', message: 'The date cannot be in the future' });
      if (body.kind === 'PLACEMENT') errors.push(...placementErrors(body.placement, b.batch_quantity ?? 0));
      else if (body.placement) errors.push({ field: 'body.placement', message: 'Placement figures belong to a placement verification only' });
      if (errors.length) throw AppError.validation(errors);
      const v = await one<{ id: string }>(
        `INSERT INTO milestone_verifications (batch_id, kind, event_date, details, remarks, submitted_by)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6) RETURNING id`,
        [batchId, body.kind, body.event_date, json({}), body.remarks ?? null, who.id],
        tx,
      ).catch((err) => {
        if (violated(err) === 'uq_verifications_live')
          throw AppError.duplicate(`This batch already has a ${KIND_LABEL[body.kind].toLowerCase()} verification. Withdraw or reject it first.`);
        throw err;
      });
      if (body.kind === 'PLACEMENT' && body.placement) {
        const p = body.placement;
        await tx.query(
          `INSERT INTO placement_verifications (verification_id, successful_candidates, employed, self_employed, in_both, placement_percentage)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [v!.id, p.successful_candidates, p.employed, p.self_employed, p.in_both, placementPercentage(p)],
        );
      }
      const after = await get(v!.id, tx);
      await audit(tx, who, { action: 'verification.submit', entity: 'verification', recordId: v!.id, after });
      await refreshBatch(tx, batchId);
      return after;
    });
  },

  decide(who: By, id: string, approve: boolean, reason: string | null) {
    return transaction(async (tx) => {
      const v = await lockVerification(tx, id);
      if (v.status !== 'SUBMITTED') throw AppError.state('Only a submitted verification can be approved or rejected.');
      if (approve && v.submitted_by === who.id && !(await getSettings(tx)).verification_self_approval)
        throw AppError.forbidden('Another user must approve a verification you submitted.');
      await tx.query(
        'UPDATE milestone_verifications SET status = $2, decided_by = $3, decided_at = now(), decision_reason = $4 WHERE id = $1',
        [id, approve ? 'APPROVED' : 'REJECTED', who.id, reason],
      );
      await audit(tx, who, {
        action: approve ? 'verification.approve' : 'verification.reject',
        entity: 'verification',
        recordId: id,
        before: { status: v.status },
        after: { status: approve ? 'APPROVED' : 'REJECTED' },
        reason,
      });
      await refreshBatch(tx, v.batch_id);
      return get(id, tx);
    });
  },

  /*
   * Takes a verification back (a wrong entry). An approved one needs the approve permission. Once a milestone has been invoiced
   * on it, the invoice must be cancelled first (checked from Phase 4 on, when invoices exist).
   */
  withdraw(who: By, id: string, reason: string, mayWithdrawApproved: boolean) {
    return transaction(async (tx) => {
      const v = await lockVerification(tx, id);
      if (!['SUBMITTED', 'APPROVED'].includes(v.status)) throw AppError.state('This verification is already closed.');
      if (v.status === 'APPROVED' && !mayWithdrawApproved) throw AppError.forbidden('Only a user who can approve verifications can withdraw an approved one.');
      const relying = await invoicesRelyingOn(tx, v.batch_id, v.kind);
      if (relying.length)
        throw AppError.state(`Invoice ${relying.join(', ')} was issued on this verification. Cancel the invoice first, with a reason.`);
      await tx.query("UPDATE milestone_verifications SET status = 'WITHDRAWN', decision_reason = $2 WHERE id = $1", [id, reason]);
      await audit(tx, who, {
        action: 'verification.withdraw',
        entity: 'verification',
        recordId: id,
        before: { status: v.status },
        after: { status: 'WITHDRAWN' },
        reason,
      });
      await refreshBatch(tx, v.batch_id);
      return get(id, tx);
    });
  },

  /* Evidence can be added or removed while the verification waits for its decision. */
  async attach(who: By, id: string, kind: string, file: { originalname: string; buffer: Buffer }) {
    const type = sniff(file.originalname, file.buffer);
    if (!type) throw AppError.validation([{ field: 'file', message: `The file must be a ${ACCEPTED} file` }]);
    const stored = await saveFile('verifications', type.ext, file.buffer);
    try {
      return await transaction(async (tx) => {
        const v = await lockVerification(tx, id);
        if (v.status !== 'SUBMITTED') throw AppError.state('Documents can be added only while the verification waits for approval.');
        const name = file.originalname.replace(/[\\/\u0000-\u001f]/g, '_').slice(-255) || `document.${type.ext}`;
        const d = (await one<{ id: string }>(
          `INSERT INTO documents (owner_type, owner_id, kind, file_name, mime_type, size_bytes, sha256, storage_key, uploaded_by)
           VALUES ('VERIFICATION', $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [id, kind, name, type.mime, stored.size, stored.sha256, stored.key, who.id],
          tx,
        ))!;
        await audit(tx, who, {
          action: 'document.upload',
          entity: 'verification',
          recordId: id,
          after: { document_id: d.id, kind, file_name: name, sha256: stored.sha256, size_bytes: stored.size },
        });
        await refreshBatch(tx, v.batch_id);
        return get(id, tx);
      });
    } catch (err) {
      await removeFile(stored.key);
      throw err;
    }
  },

  removeDocument(who: By, documentId: string, reason: string) {
    return transaction(async (tx) => {
      const d = await one<{ owner_id: string; kind: string; file_name: string }>(
        "SELECT owner_id, kind, file_name FROM documents WHERE id = $1 AND owner_type = 'VERIFICATION' AND deleted_at IS NULL FOR UPDATE",
        [documentId],
        tx,
      );
      if (!d) throw AppError.notFound('Document not found');
      const v = await lockVerification(tx, d.owner_id);
      if (v.status !== 'SUBMITTED') throw AppError.state('Documents can be removed only while the verification waits for approval.');
      /* The file stays on disk and the row stays (deleted_at): evidence is history. */
      await tx.query('UPDATE documents SET deleted_at = now(), deleted_by = $2 WHERE id = $1', [documentId, who.id]);
      await audit(tx, who, { action: 'document.remove', entity: 'verification', recordId: v.id, before: { document_id: documentId, kind: d.kind, file_name: d.file_name }, reason });
      await refreshBatch(tx, v.batch_id);
      return get(v.id, tx);
    });
  },

  async download(documentId: string) {
    const d = await one<{ file_name: string; mime_type: string; storage_key: string; size_bytes: number }>(
      "SELECT file_name, mime_type, storage_key, size_bytes FROM documents WHERE id = $1 AND owner_type = 'VERIFICATION' AND deleted_at IS NULL",
      [documentId],
    );
    if (!d) throw AppError.notFound('Document not found');
    return { ...d, stream: readFile(d.storage_key) };
  },
};
