import multer from 'multer';
import { z } from 'zod';
import { env } from '../../config/env';
import { Api, by, record } from '../../http/api';
import { AppError } from '../../http/errors';
import { created, ok } from '../../http/respond';
import { amount, idParams, isoDate, optionalText, paging, reason, uuid } from '../../http/schemas';
import { ACCEPTED } from '../../lib/storage';
import { paymentsService } from './payments.service';

/* Payments received against invoices (PRD §12): add, reverse, correct, history, supporting documents. */
export const paymentsApi = new Api('Payments');

const paymentBody = {
  amount: amount('Payment received amount'),
  payment_date: isoDate('Payment received date'),
  payment_mode: z.string({ required_error: 'Payment mode is required' }).trim().toUpperCase().regex(/^[A-Z0-9_]{2,30}$/, 'Choose a payment mode'),
  transaction_reference: optionalText('Transaction reference number', 100).optional(),
  remarks: optionalText('Remarks', 1000).optional(),
};

paymentsApi.get(
  '/invoices/:id/payments',
  {
    auth: 'user',
    can: 'payments.view',
    summary: 'An invoice with what was received and outstanding, and every payment transaction on it in order',
    params: idParams,
    notFound: 'Invoice not found',
  },
  async (c) => ok(c.res, await paymentsService.forInvoice(c.params.id)),
);

paymentsApi.post(
  '/invoices/:id/payments',
  {
    auth: 'user',
    can: 'payments.add',
    summary: 'Records a full or partial payment received against an issued invoice (not above the outstanding unless allowed in settings)',
    status: 201,
    params: idParams,
    notFound: 'Invoice not found',
    body: z.object(paymentBody).strict(),
  },
  async (c) => created(c.res, await paymentsService.add(by(c), c.params.id, c.body), 'Payment recorded'),
);

paymentsApi.get(
  '/payments',
  {
    auth: 'user',
    can: 'payments.view_history',
    summary: 'Payment transaction history, newest first, with the amount received in the filter',
    query: z
      .object({
        ...paging,
        search: z.string().trim().max(100).optional(),
        program_id: uuid.optional(),
        course_id: uuid.optional(),
        centre_id: uuid.optional(),
        batch_id: uuid.optional(),
        annexure_type_id: uuid.optional(),
        invoice_id: uuid.optional(),
        milestone_code: z.string().trim().toUpperCase().max(10).optional(),
        entry_type: z.enum(['PAYMENT', 'REVERSAL']).optional(),
        status: z.enum(['ACTIVE', 'REVERSED', 'REVERSAL']).optional(),
        payment_mode: z.string().trim().toUpperCase().max(30).optional(),
        from: isoDate('From').optional(),
        to: isoDate('To').optional(),
      })
      .strict(),
  },
  async (c) => {
    const r = await paymentsService.list(c.query);
    ok(c.res, r.data, undefined, r.meta);
  },
);

paymentsApi.get(
  '/payments/:id',
  { auth: 'user', can: 'payments.view', summary: 'One payment transaction', params: idParams, notFound: 'Payment not found' },
  async (c) => ok(c.res, await paymentsService.get(c.params.id)),
);

paymentsApi.post(
  '/payments/:id/reverse',
  {
    auth: 'user',
    can: 'payments.edit',
    summary: 'Reverses a payment with a reason (a new reversal transaction; the payment itself is kept unchanged)',
    params: idParams,
    notFound: 'Payment not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await paymentsService.reverse(by(c), c.params.id, c.body.reason), 'Payment reversed'),
);

paymentsApi.post(
  '/payments/:id/correct',
  {
    auth: 'user',
    can: 'payments.edit',
    summary: 'Edits a payment: reverses it and records the corrected payment in its place, with a reason, in one step',
    params: idParams,
    notFound: 'Payment not found',
    body: z.object({ ...paymentBody, reason }).strict(),
  },
  async (c) => {
    const { reason: why, ...input } = c.body;
    ok(c.res, await paymentsService.correct(by(c), c.params.id, input, why), 'Payment corrected');
  },
);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: env.UPLOAD_MAX_MB * 1024 * 1024, files: 1, fields: 5 } });
const documentKind = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_]{2,40}$/, 'Document kind: a code of 2 to 40 letters, digits or _')
  .default('PAYMENT_PROOF');

paymentsApi.post(
  '/payments/:id/documents',
  {
    auth: 'user',
    can: 'payments.add',
    summary: `Adds a supporting document (${ACCEPTED}, at most ${env.UPLOAD_MAX_MB} MB) to a payment`,
    status: 201,
    params: idParams,
    notFound: 'Payment not found',
    multipart: { receive: upload.single('file'), description: 'Fields: `file` (the document) and optionally `kind` (default PAYMENT_PROOF)' },
  },
  async (c) => {
    if (!c.req.file) throw AppError.validation([{ field: 'file', message: 'Choose a file' }]);
    const kind = documentKind.safeParse((c.req.body as { kind?: string } | undefined)?.kind ?? undefined);
    if (!kind.success) throw AppError.validation([{ field: 'kind', message: kind.error.issues[0]!.message }]);
    created(c.res, await paymentsService.attach(by(c), c.params.id, kind.data, c.req.file), 'Document added');
  },
);

paymentsApi.delete(
  '/payment-documents/:id',
  {
    auth: 'user',
    can: 'payments.edit',
    summary: 'Removes a supporting document from a payment (kept in the history)',
    params: idParams,
    notFound: 'Document not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await paymentsService.removeDocument(by(c), c.params.id, c.body.reason), 'Document removed'),
);

paymentsApi.get(
  '/payment-documents/:id/download',
  { auth: 'user', can: 'payments.view', summary: 'Downloads a payment supporting document', params: idParams, notFound: 'Document not found', file: 'The document' },
  async (c) => {
    const d = await paymentsService.download(c.params.id);
    await record(c, { action: 'document.download', entity: 'payment', recordId: d.owner_id, after: { document_id: c.params.id, file_name: d.file_name } });
    c.res.setHeader('Content-Type', d.mime_type);
    c.res.setHeader('Content-Length', String(d.size_bytes));
    c.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(d.file_name)}`);
    c.res.setHeader('X-Content-Type-Options', 'nosniff');
    await new Promise<void>((resolve, reject) => {
      d.stream.on('error', reject).on('end', resolve).pipe(c.res);
    });
  },
);
