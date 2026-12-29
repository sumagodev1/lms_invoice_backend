import { one, rows, type Db } from '../../db/database';
import { AppError } from '../../http/errors';

/*
 * How a payment transaction reads (PRD §12.2, §12.6): its invoice, batch and milestone; amount, date, reference, mode and
 * remarks; the outstanding before and after it; who added it and when; and, once it has been reversed, who did that and when
 * (shown as Updated By / Updated At, since the row itself is never changed).
 */
export const PAYMENT_COLUMNS = `p.id, p.transaction_number, p.invoice_id, i.invoice_number, i.invoice_date, i.total_amount::text AS invoice_amount,
    i.status AS invoice_status, i.batch_id, b.name AS batch_name, b.external_code, b.program_id, pr.name AS program_name, b.course_id, c.name AS course_name,
    b.centre_id, ce.name AS centre_name,
    i.annexure_type_id, a.code AS annexure_code, a.name AS annexure_name, i.milestone_id, i.milestone_code, i.milestone_name,
    p.entry_type, p.reverses_payment_id, rv.transaction_number AS reverses_transaction_number,
    p.replaces_payment_id, rp.transaction_number AS replaces_transaction_number,
    p.amount::text, p.payment_date, p.transaction_reference, p.payment_mode, p.remarks, p.reason,
    p.previous_outstanding::text, p.new_outstanding::text,
    p.created_at AS added_at, p.created_by AS added_by, ua.name AS added_by_name,
    CASE WHEN p.entry_type = 'REVERSAL' THEN 'REVERSAL' WHEN r.id IS NOT NULL THEN 'REVERSED' ELSE 'ACTIVE' END AS status,
    r.id AS reversed_by_payment_id, r.transaction_number AS reversed_by_transaction_number, r.reason AS reversal_reason,
    nx.id AS replaced_by_payment_id, nx.transaction_number AS replaced_by_transaction_number,
    r.created_at AS updated_at, r.created_by AS updated_by, ur.name AS updated_by_name,
    coalesce((SELECT json_agg(json_build_object('id', d.id, 'kind', d.kind, 'file_name', d.file_name, 'mime_type', d.mime_type,
                'size_bytes', d.size_bytes, 'uploaded_at', d.uploaded_at) ORDER BY d.uploaded_at)
              FROM documents d WHERE d.owner_type = 'PAYMENT' AND d.owner_id = p.id AND d.deleted_at IS NULL), '[]') AS documents`;

export const PAYMENT_FROM = `FROM invoice_payments p
  JOIN invoices i ON i.id = p.invoice_id
  JOIN batches b ON b.id = i.batch_id
  JOIN programs pr ON pr.id = b.program_id
  JOIN courses c ON c.id = b.course_id
  JOIN annexure_types a ON a.id = i.annexure_type_id
  JOIN users ua ON ua.id = p.created_by
  LEFT JOIN centres ce ON ce.id = b.centre_id
  LEFT JOIN invoice_payments rv ON rv.id = p.reverses_payment_id
  LEFT JOIN invoice_payments rp ON rp.id = p.replaces_payment_id
  LEFT JOIN invoice_payments r ON r.reverses_payment_id = p.id
  LEFT JOIN invoice_payments nx ON nx.replaces_payment_id = p.id
  LEFT JOIN users ur ON ur.id = r.created_by`;

export interface PaymentRow {
  id: string;
  transaction_number: string;
  invoice_id: string;
  batch_id: string;
  entry_type: 'PAYMENT' | 'REVERSAL';
  amount: string;
  status: 'ACTIVE' | 'REVERSED' | 'REVERSAL';
}

export async function getPayment(id: string, db?: Db) {
  const p = await one<PaymentRow>(`SELECT ${PAYMENT_COLUMNS} ${PAYMENT_FROM} WHERE p.id = $1`, [id], db);
  if (!p) throw AppError.notFound('Payment not found');
  return p;
}

/* Every transaction of an invoice, in the order they were recorded. */
export const paymentsOf = (db: Db | undefined, invoiceId: string) =>
  rows<PaymentRow>(`SELECT ${PAYMENT_COLUMNS} ${PAYMENT_FROM} WHERE p.invoice_id = $1 ORDER BY p.created_at, p.transaction_number`, [invoiceId], db);
