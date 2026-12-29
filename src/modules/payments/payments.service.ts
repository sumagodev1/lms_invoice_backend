import { randomUUID } from 'node:crypto';
import { one, rows, transaction, type Db } from '../../db/database';
import { refreshBatch } from '../../domain/milestones/engine';
import { lockBatchOf } from '../../domain/locks';
import { nextNumber } from '../../domain/numbering';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { pageMeta } from '../../http/respond';
import { audit } from '../../lib/audit';
import { today } from '../../lib/dates';
import { inr } from '../../lib/format';
import { dec, money } from '../../lib/money';
import { ACCEPTED, readFile, removeFile, saveFile, sniff } from '../../lib/storage';
import { getInvoice } from '../invoices/invoices.service';
import { receivedSql } from '../invoices/received';
import { getSettings, type Settings } from '../settings/settings';
import { getPayment, PAYMENT_COLUMNS, PAYMENT_FROM, paymentsOf } from './payments.query';

/*
 * Payments received (PRD §12): any number of full or partial payments against one issued invoice, each its own transaction with
 * the outstanding before and after it. Total received = payments − reversals; outstanding = invoice total − received (§12.4).
 *
 * Nothing is overwritten (§12.6): a wrong payment is reversed with a reason, and an edit is that reversal plus a new payment
 * naming the one it replaces, in one transaction. Each write is audited and refreshes the milestone's status (Generated →
 * Partially Paid → Paid, or Overdue after the due date).
 */
export interface PaymentInput {
  amount: string;
  payment_date: string;
  payment_mode: string;
  transaction_reference?: string | null;
  remarks?: string | null;
}

export interface PaymentQuery {
  page: number;
  limit: number;
  search?: string;
  program_id?: string;
  course_id?: string;
  centre_id?: string;
  batch_id?: string;
  annexure_type_id?: string;
  invoice_id?: string;
  milestone_code?: string;
  entry_type?: 'PAYMENT' | 'REVERSAL';
  status?: 'ACTIVE' | 'REVERSED' | 'REVERSAL';
  payment_mode?: string;
  from?: string;
  to?: string;
}

/* Locks the invoice (payments on one invoice are recorded one at a time) and reads what is outstanding on it. */
async function lockInvoice(db: Db, invoiceId: string) {
  await lockBatchOf(db, 'invoices', invoiceId);
  const inv = await one<{ id: string; invoice_number: string; status: string; batch_id: string; total: string }>(
    'SELECT id, invoice_number, status, batch_id, total_amount::text AS total FROM invoices WHERE id = $1 FOR UPDATE',
    [invoiceId],
    db,
  );
  if (!inv) throw AppError.notFound('Invoice not found');
  const received = (await one<{ n: string }>(`SELECT (${receivedSql('i')})::numeric(14,2)::text AS n FROM invoices i WHERE i.id = $1`, [invoiceId], db))!.n;
  return { ...inv, received, outstanding: money(dec(inv.total).minus(received)) };
}

/* The transaction number of each payment and reversal (OPEN_QUESTIONS Q-33). */
const NUMBER_FORMAT = 'SARTHI/PAY/{FY}/{SEQ:5}';
const takenNumber = (db: Db) => async (n: string) => !!(await one('SELECT 1 FROM invoice_payments WHERE transaction_number = $1', [n], db));

async function insertEntry(
  db: Db,
  who: By,
  e: {
    invoiceId: string;
    type: 'PAYMENT' | 'REVERSAL';
    amount: string;
    date: string;
    outstanding: string;
    mode?: string | null;
    reference?: string | null;
    remarks?: string | null;
    reason?: string | null;
    reverses?: string | null;
    replaces?: string | null;
  },
) {
  const id = randomUUID();
  const number = await nextNumber(db, 'PAYMENT', NUMBER_FORMAT, today(), takenNumber(db));
  const after = e.type === 'PAYMENT' ? dec(e.outstanding).minus(e.amount) : dec(e.outstanding).plus(e.amount);
  await db.query(
    `INSERT INTO invoice_payments (id, transaction_number, invoice_id, entry_type, reverses_payment_id, replaces_payment_id, amount, payment_date,
       transaction_reference, payment_mode, remarks, reason, previous_outstanding, new_outstanding, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      id, number, e.invoiceId, e.type, e.reverses ?? null, e.replaces ?? null, money(e.amount), e.date, e.reference ?? null, e.mode ?? null,
      e.remarks ?? null, e.reason ?? null, e.outstanding, money(after), who.id,
    ],
  );
  return { id, number, new_outstanding: money(after) };
}

/* A payment, checked against the invoice and the settings (mode offered, not in the future, not above the outstanding). */
async function recordPayment(db: Db, who: By, settings: Settings, invoiceId: string, input: PaymentInput, replaces: { id: string; reason: string } | null) {
  const inv = await lockInvoice(db, invoiceId);
  if (inv.status !== 'ISSUED') throw AppError.state(`Invoice ${inv.invoice_number} is cancelled: no payment can be recorded on it.`);
  const errors: { field: string; message: string }[] = [];
  if (!settings.payment_modes.includes(input.payment_mode))
    errors.push({ field: 'body.payment_mode', message: `Choose one of the payment modes: ${settings.payment_modes.join(', ')}` });
  if (input.payment_date > today()) errors.push({ field: 'body.payment_date', message: 'The payment date cannot be in the future' });
  if (dec(input.amount).gt(inv.outstanding))
    errors.push({
      field: 'body.amount',
      message: dec(inv.outstanding).lte(0)
        ? `Invoice ${inv.invoice_number} is fully paid`
        : `The amount is more than the ₹${inr(inv.outstanding)} outstanding on invoice ${inv.invoice_number}`,
    });
  if (errors.length) throw AppError.validation(errors);
  const e = await insertEntry(db, who, {
    invoiceId,
    type: 'PAYMENT',
    amount: input.amount,
    date: input.payment_date,
    outstanding: inv.outstanding,
    mode: input.payment_mode,
    reference: input.transaction_reference,
    remarks: input.remarks,
    reason: replaces?.reason ?? null,
    replaces: replaces?.id ?? null,
  });
  await audit(db, who, {
    action: replaces ? 'payment.replace' : 'payment.add',
    entity: 'payment',
    recordId: e.id,
    reason: replaces?.reason,
    after: {
      transaction_number: e.number, invoice_number: inv.invoice_number, amount: money(input.amount), payment_date: input.payment_date,
      payment_mode: input.payment_mode, transaction_reference: input.transaction_reference ?? null, previous_outstanding: inv.outstanding,
      new_outstanding: e.new_outstanding, replaces_payment_id: replaces?.id ?? null,
    },
  });
  return { ...e, batchId: inv.batch_id };
}

async function reversePayment(db: Db, who: By, paymentId: string, reason: string) {
  const p = await one<{ invoice_id: string; entry_type: string; amount: string; transaction_number: string }>(
    'SELECT invoice_id, entry_type, amount::text, transaction_number FROM invoice_payments WHERE id = $1',
    [paymentId],
    db,
  );
  if (!p) throw AppError.notFound('Payment not found');
  const inv = await lockInvoice(db, p.invoice_id);
  if (p.entry_type !== 'PAYMENT') throw AppError.state('A reversal cannot be reversed. Record the payment again instead.');
  const done = await one<{ transaction_number: string }>('SELECT transaction_number FROM invoice_payments WHERE reverses_payment_id = $1', [paymentId], db);
  if (done) throw AppError.state(`Payment ${p.transaction_number} has already been reversed (${done.transaction_number}).`);
  const e = await insertEntry(db, who, { invoiceId: p.invoice_id, type: 'REVERSAL', amount: p.amount, date: today(), outstanding: inv.outstanding, reason, reverses: paymentId });
  await audit(db, who, {
    action: 'payment.reverse',
    entity: 'payment',
    recordId: paymentId,
    reason,
    before: { transaction_number: p.transaction_number, status: 'ACTIVE', amount: p.amount, outstanding: inv.outstanding },
    after: { status: 'REVERSED', reversal_id: e.id, reversal_transaction_number: e.number, outstanding: e.new_outstanding },
  });
  return { ...e, batchId: inv.batch_id, invoiceId: p.invoice_id };
}

const sameNumber = (err: unknown) => {
  const c = violated(err);
  if (c === 'uq_invoice_payments_reversal') return AppError.state('This payment has already been reversed.');
  if (c === 'uq_invoice_payments_replacement') return AppError.state('This payment has already been replaced.');
  return err;
};

export const paymentsService = {
  async forInvoice(invoiceId: string) {
    const invoice = await getInvoice(invoiceId);
    return { invoice, payments: await paymentsOf(undefined, invoiceId) };
  },

  get: (id: string) => getPayment(id),

  async add(who: By, invoiceId: string, input: PaymentInput) {
    try {
      return await transaction(async (tx) => {
        const settings = await getSettings(tx);
        const e = await recordPayment(tx, who, settings, invoiceId, input, null);
        await refreshBatch(tx, e.batchId);
        return getPayment(e.id, tx);
      });
    } catch (err) {
      throw sameNumber(err);
    }
  },

  async reverse(who: By, paymentId: string, reason: string) {
    try {
      return await transaction(async (tx) => {
        const e = await reversePayment(tx, who, paymentId, reason);
        await refreshBatch(tx, e.batchId);
        return getPayment(paymentId, tx);
      });
    } catch (err) {
      throw sameNumber(err);
    }
  },

  /* An edit (PRD §3.4 "Edit Payment"): the payment is reversed and the corrected one recorded in its place, together. */
  async correct(who: By, paymentId: string, input: PaymentInput, reason: string) {
    try {
      return await transaction(async (tx) => {
        const settings = await getSettings(tx);
        const r = await reversePayment(tx, who, paymentId, reason);
        const e = await recordPayment(tx, who, settings, r.invoiceId, input, { id: paymentId, reason });
        await refreshBatch(tx, e.batchId);
        return { replaced: await getPayment(paymentId, tx), payment: await getPayment(e.id, tx) };
      });
    } catch (err) {
      throw sameNumber(err);
    }
  },

  /* Payment history (PRD §12.6, §21 step 9), newest first, with the amount received in the filter. */
  async list(q: PaymentQuery) {
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.search)
      add(
        "(lower(x.transaction_number) LIKE ? OR lower(x.invoice_number) LIKE ? OR lower(coalesce(x.transaction_reference, '')) LIKE ? OR lower(x.batch_name) LIKE ? OR lower(coalesce(x.external_code, '')) LIKE ?)",
        `%${q.search.toLowerCase()}%`,
      );
    if (q.program_id) add('x.program_id = ?', q.program_id);
    if (q.course_id) add('x.course_id = ?', q.course_id);
    if (q.centre_id) add('x.centre_id = ?', q.centre_id);
    if (q.batch_id) add('x.batch_id = ?', q.batch_id);
    if (q.annexure_type_id) add('x.annexure_type_id = ?', q.annexure_type_id);
    if (q.invoice_id) add('x.invoice_id = ?', q.invoice_id);
    if (q.milestone_code) add('x.milestone_code = ?', q.milestone_code);
    if (q.entry_type) add('x.entry_type = ?', q.entry_type);
    if (q.status) add('x.status = ?', q.status);
    if (q.payment_mode) add('x.payment_mode = ?', q.payment_mode);
    if (q.from) add('x.payment_date >= ?::date', q.from);
    if (q.to) add('x.payment_date <= ?::date', q.to);
    const base = `(SELECT ${PAYMENT_COLUMNS} ${PAYMENT_FROM}) x ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
    const totals = (await one<{ n: number; received: string }>(
      `SELECT count(*)::int AS n,
              coalesce(sum(CASE WHEN x.entry_type = 'PAYMENT' THEN x.amount::numeric ELSE -x.amount::numeric END), 0)::numeric(14,2)::text AS received
       FROM ${base}`,
      params,
    ))!;
    params.push(q.limit, (q.page - 1) * q.limit);
    const data = await rows(
      `SELECT x.* FROM ${base} ORDER BY x.added_at DESC, x.transaction_number DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { data, meta: { ...pageMeta(q.page, q.limit, totals.n), totals: { received: totals.received } } };
  },

  /* ── Supporting documents (PRD §12.2) ─────────────────────────────────────────────────────────────────────────────── */
  async attach(who: By, paymentId: string, kind: string, file: { originalname: string; buffer: Buffer }) {
    const type = sniff(file.originalname, file.buffer);
    if (!type) throw AppError.validation([{ field: 'file', message: `The file must be a ${ACCEPTED} file` }]);
    const stored = await saveFile('payments', type.ext, file.buffer);
    try {
      return await transaction(async (tx) => {
        const p = await getPayment(paymentId, tx);
        if (p.status !== 'ACTIVE') throw AppError.state('Documents can be added only to a payment that stands (not reversed, not a reversal).');
        const name = file.originalname.replace(/[\\/\u0000-\u001f]/g, '_').slice(-255) || `document.${type.ext}`;
        const d = (await one<{ id: string }>(
          `INSERT INTO documents (owner_type, owner_id, kind, file_name, mime_type, size_bytes, sha256, storage_key, uploaded_by)
           VALUES ('PAYMENT', $1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [paymentId, kind, name, type.mime, stored.size, stored.sha256, stored.key, who.id],
          tx,
        ))!;
        await audit(tx, who, {
          action: 'document.upload',
          entity: 'payment',
          recordId: paymentId,
          after: { document_id: d.id, kind, file_name: name, sha256: stored.sha256, size_bytes: stored.size },
        });
        return getPayment(paymentId, tx);
      });
    } catch (err) {
      await removeFile(stored.key);
      throw err;
    }
  },

  removeDocument(who: By, documentId: string, reason: string) {
    return transaction(async (tx) => {
      const d = await one<{ owner_id: string; kind: string; file_name: string }>(
        "SELECT owner_id, kind, file_name FROM documents WHERE id = $1 AND owner_type = 'PAYMENT' AND deleted_at IS NULL FOR UPDATE",
        [documentId],
        tx,
      );
      if (!d) throw AppError.notFound('Document not found');
      /* The file stays on disk and the row stays (deleted_at): evidence is history. */
      await tx.query('UPDATE documents SET deleted_at = now(), deleted_by = $2 WHERE id = $1', [documentId, who.id]);
      await audit(tx, who, { action: 'document.remove', entity: 'payment', recordId: d.owner_id, before: { document_id: documentId, kind: d.kind, file_name: d.file_name }, reason });
      return getPayment(d.owner_id, tx);
    });
  },

  async download(documentId: string) {
    const d = await one<{ owner_id: string; file_name: string; mime_type: string; storage_key: string; size_bytes: number }>(
      "SELECT owner_id, file_name, mime_type, storage_key, size_bytes FROM documents WHERE id = $1 AND owner_type = 'PAYMENT' AND deleted_at IS NULL",
      [documentId],
    );
    if (!d) throw AppError.notFound('Document not found');
    return { ...d, stream: readFile(d.storage_key) };
  },
};
