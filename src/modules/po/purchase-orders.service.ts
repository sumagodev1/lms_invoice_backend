import { randomUUID } from 'node:crypto';
import { json, one, rows, transaction, type Db } from '../../db/database';
import { nextNumber } from '../../domain/numbering';
import { buildPoContent, type PoContent } from '../../domain/po';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { pageMeta } from '../../http/respond';
import { audit } from '../../lib/audit';
import { today } from '../../lib/dates';
import { readFile, removeFile, saveFile } from '../../lib/storage';
import { PDF_MIME } from '../../pdf/kit';
import { renderPurchaseOrder } from '../../pdf/purchase-order';
import { poInputs } from './po-inputs';
import { applicableVersion, logoOf } from './po-templates.service';

/*
 * Purchase orders (PRD §11.5): an authorised user generates the PO of an approved batch; the server finds the active template
 * that applies, fills it with the batch and its financial terms, takes the next number (§16), makes the PDF, and stores the
 * PO with the template id and version and every value printed. A PO is never changed or regenerated: a wrong one is cancelled
 * with a reason (kept, with its PDF and number), and a new one generated. One issued PO per batch (OPEN_QUESTIONS Q-28).
 */
interface PoRow {
  id: string;
  po_number: string;
  po_date: string;
  status: 'ISSUED' | 'CANCELLED';
  batch_id: string;
  batch_name: string;
  external_code: string | null;
  program_id: string;
  program_name: string;
  course_id: string;
  course_name: string;
  centre_id: string | null;
  centre_name: string | null;
  annexure_code: string;
  annexure_name: string;
  quantity: number;
  taxable_amount: string;
  gst_amount: string;
  total_amount: string;
  template_id: string;
  template_code: string;
  template_name: string;
  template_version_id: string;
  template_version: number;
  document_id: string;
  created_at: Date;
  created_by_name: string | null;
  cancelled_at: Date | null;
  cancelled_by_name: string | null;
  cancel_reason: string | null;
}

const SELECT = `SELECT po.id, po.po_number, po.po_date, po.status, po.batch_id, b.name AS batch_name, b.external_code, b.program_id, p.name AS program_name,
    b.course_id, c.name AS course_name, b.centre_id, ce.name AS centre_name, a.code AS annexure_code, a.name AS annexure_name, po.quantity, po.taxable_amount::text,
    po.gst_amount::text, po.total_amount::text, po.template_id, t.code AS template_code, t.name AS template_name, po.template_version_id,
    po.template_version, po.document_id, po.created_at, uc.name AS created_by_name, po.cancelled_at, ux.name AS cancelled_by_name,
    po.cancel_reason
  FROM purchase_orders po
  JOIN batches b ON b.id = po.batch_id
  JOIN programs p ON p.id = b.program_id
  JOIN courses c ON c.id = b.course_id
  JOIN annexure_types a ON a.id = b.annexure_type_id
  JOIN po_templates t ON t.id = po.template_id
  LEFT JOIN centres ce ON ce.id = b.centre_id
  LEFT JOIN users uc ON uc.id = po.created_by
  LEFT JOIN users ux ON ux.id = po.cancelled_by`;

export interface PoQuery {
  page: number;
  limit: number;
  search?: string;
  program_id?: string;
  course_id?: string;
  centre_id?: string;
  batch_id?: string;
  annexure_type_id?: string;
  status?: 'ISSUED' | 'CANCELLED';
  from?: string;
  to?: string;
}

async function getPo(id: string, db?: Db) {
  const po = await one<PoRow & { content: PoContent }>(
    `SELECT x.*, po2.content FROM (${SELECT} WHERE po.id = $1) x JOIN purchase_orders po2 ON po2.id = x.id`,
    [id],
    db,
  );
  if (!po) throw AppError.notFound('Purchase order not found');
  return po;
}

export const purchaseOrdersService = {
  async list(q: PoQuery) {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.search) add("(po.po_number ILIKE '%' || ? || '%' OR b.name ILIKE '%' || ? || '%' OR b.external_code ILIKE '%' || ? || '%')", q.search);
    if (q.program_id) add('b.program_id = ?', q.program_id);
    if (q.course_id) add('b.course_id = ?', q.course_id);
    if (q.centre_id) add('b.centre_id = ?', q.centre_id);
    if (q.batch_id) add('po.batch_id = ?', q.batch_id);
    if (q.annexure_type_id) add('b.annexure_type_id = ?', q.annexure_type_id);
    if (q.status) add('po.status = ?', q.status);
    if (q.from) add('po.po_date >= ?::date', q.from);
    if (q.to) add('po.po_date <= ?::date', q.to);
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM (${SELECT} ${filter}) x`, params))!.n;
    params.push(q.limit, (q.page - 1) * q.limit);
    const data = await rows<PoRow>(`${SELECT} ${filter} ORDER BY po.po_date DESC, po.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { data, meta: pageMeta(q.page, q.limit, total) };
  },

  get: (id: string) => getPo(id),

  forBatch: (batchId: string) => rows<PoRow>(`${SELECT} WHERE po.batch_id = $1 ORDER BY po.created_at DESC`, [batchId]),

  async generate(who: By, batchId: string) {
    let savedKey: string | null = null;
    try {
      return await transaction(async (tx) => {
        const i = await poInputs(tx, batchId, true);
        const issued = await one<{ po_number: string }>("SELECT po_number FROM purchase_orders WHERE batch_id = $1 AND status = 'ISSUED'", [batchId], tx);
        if (issued) throw AppError.duplicate(`This batch already has PO ${issued.po_number}. Cancel it, with a reason, to generate a new one.`);
        const template = await applicableVersion(tx, i.annexureTypeId, i.programId);
        if (!template) throw AppError.state('No active PO template applies to this batch. Ask the Super Admin to activate one.');
        const date = today();
        const number = await nextNumber(tx, 'PO', template.number_format, date, async (n) => !!(await one('SELECT 1 FROM purchase_orders WHERE po_number = $1', [n], tx)));
        const content = buildPoContent({
          number,
          date,
          template,
          batch: i.batch,
          terms: i.terms,
          snapshotRevision: i.revision,
          milestones: i.milestones,
        });
        const pdf = await renderPurchaseOrder(content, { logo: await logoOf(tx, template.logo_document_id) });
        const saved = await saveFile('purchase_orders', 'pdf', pdf);
        savedKey = saved.key;
        const id = randomUUID();
        const doc = (await one<{ id: string }>(
          `INSERT INTO documents (owner_type, owner_id, kind, file_name, mime_type, size_bytes, sha256, storage_key, uploaded_by)
           VALUES ('PURCHASE_ORDER', $1, 'PO_PDF', $2, $3, $4, $5, $6, $7) RETURNING id`,
          [id, `${number.replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf`, PDF_MIME, saved.size, saved.sha256, saved.key, who.id],
          tx,
        ))!;
        await tx.query(
          `INSERT INTO purchase_orders (id, po_number, po_date, batch_id, snapshot_id, template_id, template_version_id, template_version,
             quantity, taxable_amount, gst_amount, total_amount, content, document_id, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15)`,
          [
            id, number, date, batchId, i.snapshotId, template.template_id, template.id, template.version, content.quantity,
            content.amounts.taxable, content.amounts.gst, content.amounts.total, json(content), doc.id, who.id,
          ],
        );
        await audit(tx, who, {
          action: 'purchase_order.generate',
          entity: 'purchase_order',
          recordId: id,
          after: {
            po_number: number, po_date: date, batch_id: batchId, template_id: template.template_id, template_version: template.version,
            quantity: content.quantity, total_amount: content.amounts.total, sha256: saved.sha256,
          },
        });
        return getPo(id, tx);
      });
    } catch (err) {
      if (savedKey) await removeFile(savedKey);
      if (violated(err) === 'uq_purchase_orders_issued') throw AppError.duplicate('This batch already has an issued PO.');
      throw err;
    }
  },

  cancel(who: By, id: string, reason: string) {
    return transaction(async (tx) => {
      const po = await one<{ status: string; po_number: string }>('SELECT status, po_number FROM purchase_orders WHERE id = $1 FOR UPDATE', [id], tx);
      if (!po) throw AppError.notFound('Purchase order not found');
      if (po.status !== 'ISSUED') throw AppError.state('This PO is already cancelled.');
      await tx.query(
        "UPDATE purchase_orders SET status = 'CANCELLED', cancelled_at = now(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1",
        [id, who.id, reason],
      );
      await audit(tx, who, { action: 'purchase_order.cancel', entity: 'purchase_order', recordId: id, reason, before: { status: 'ISSUED' }, after: { status: 'CANCELLED', po_number: po.po_number } });
      return getPo(id, tx);
    });
  },

  async download(id: string) {
    const po = await getPo(id);
    const d = (await one<{ file_name: string; mime_type: string; size_bytes: number; storage_key: string; sha256: string }>(
      'SELECT file_name, mime_type, size_bytes, storage_key, sha256 FROM documents WHERE id = $1',
      [po.document_id],
    ))!;
    return { ...d, po_number: po.po_number, stream: readFile(d.storage_key) };
  },
};
