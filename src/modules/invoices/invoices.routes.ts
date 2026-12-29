import { z } from 'zod';
import { MILESTONE_STATUSES } from '../../domain/milestones/types';
import { Api, by, record } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { created, ok } from '../../http/respond';
import { AppError } from '../../http/errors';
import { INVOICE_NUMBER, INVOICE_NUMBER_MAX } from '../../domain/numbering';
import { idParams, isoDate, optionalText, paging, positiveInt, reason, uuid } from '../../http/schemas';
import { invoicesService } from './invoices.service';

/* Batch-wise invoicing grid (PRD §8), milestone details and invoice quantity (§8.6, §9), invoices (§7, §10, §17). */
export const invoicesApi = new Api('Invoicing');

/* Typed before the invoice is issued (OPEN_QUESTIONS Q-77). */
const numberAndDate = {
  invoice_number: z.string().trim().regex(INVOICE_NUMBER, `At most ${INVOICE_NUMBER_MAX} characters: letters, digits, / and - (GST rule)`).optional(),
  invoice_date: isoDate('Invoice date').optional(),
};

invoicesApi.get(
  '/invoicing/batches',
  {
    auth: 'user',
    can: 'invoices.view',
    summary: 'The invoicing grid: course, dates and milestones (from configuration) of each batch, with what each would be invoiced at, its invoice, and who last changed its student count',
    query: z
      .object({
        ...paging,
        search: z.string().trim().max(100).optional(),
        program_id: uuid.optional(),
        course_id: uuid.optional(),
        centre_id: uuid.optional(),
        annexure_type_id: uuid.optional(),
        milestone_status: z.enum(MILESTONE_STATUSES).optional(),
      })
      .strict(),
  },
  async (c) => {
    const r = await invoicesService.grid(c.query);
    ok(c.res, r.data, undefined, r.meta);
  },
);

invoicesApi.get(
  '/batch-milestones/:id/details',
  {
    auth: 'user',
    can: 'invoices.view',
    summary: 'Milestone details: quantities, fee, amounts, invoice, payments, eligibility, approval and quantity history',
    params: idParams,
    notFound: 'Milestone not found',
  },
  async (c) => ok(c.res, await invoicesService.milestoneDetails(c.params.id)),
);

invoicesApi.patch(
  '/batch-milestones/:id/invoice-quantity',
  {
    auth: 'user',
    can: 'invoices.update_quantity',
    summary: "Changes a milestone's invoice quantity with a reason (before its invoice is issued); amounts and GST are recalculated",
    params: idParams,
    notFound: 'Milestone not found',
    body: z.object({ quantity: positiveInt('Invoice quantity'), reason }).strict(),
  },
  async (c) =>
    ok(
      c.res,
      await invoicesService.updateQuantity(by(c), c.params.id, c.body.quantity, c.body.reason, can(userOf(c.res), 'invoices.exceed_quantity')),
      'Invoice quantity changed',
    ),
);

invoicesApi.get(
  '/batch-milestones/:id/quantity-preview',
  {
    auth: 'user',
    can: ['invoices.update_quantity', 'invoices.generate'],
    summary: 'What the milestone would be invoiced at on another quantity, or for another client: taxable amount, GST and total. Saves nothing',
    params: idParams,
    notFound: 'Milestone not found',
    query: z.object({ quantity: z.coerce.number().pipe(positiveInt('Invoice quantity')), client_id: uuid.optional() }).strict(),
  },
  async (c) => ok(c.res, await invoicesService.quantityPreview(c.params.id, c.query.quantity, c.query.client_id)),
);

invoicesApi.get(
  '/batch-milestones/:id/quantity-history',
  { auth: 'user', can: 'invoices.view', summary: 'Every change of the invoice quantity of a milestone', params: idParams, notFound: 'Milestone not found' },
  async (c) => ok(c.res, await invoicesService.quantityHistory(c.params.id)),
);

invoicesApi.get(
  '/batch-milestones/:id/next-invoice',
  {
    auth: 'user',
    can: 'invoices.generate',
    summary: 'The number the next invoice of this milestone would get on a date (today without one), and the first and last date it may have. Counts and saves nothing',
    params: idParams,
    notFound: 'Milestone not found',
    query: z.object({ date: isoDate('Invoice date').optional() }).strict(),
  },
  async (c) => ok(c.res, await invoicesService.nextInvoice(c.params.id, c.query.date)),
);

invoicesApi.post(
  '/batch-milestones/:id/invoices',
  {
    auth: 'user',
    can: 'invoices.generate',
    summary:
      "Generates the milestone's tax invoice with the batch's Annexure service, after checking every condition again. The client billed, the student count and the references printed (Engagement Order, Batch-wise Order and its date) can be changed with it, and must be given when empty (OPEN_QUESTIONS Q-66). Its number and date can be given too; without them it gets the next number and today (Q-77)",
    status: 201,
    params: idParams,
    notFound: 'Milestone not found',
    body: z
      .object({
        /* The total the user was shown: refused (409) when it is no longer that. */
        expected_total: z.string().regex(/^\d{1,12}\.\d{2}$/, 'An amount like 12500.00').optional(),
        quantity: positiveInt('Invoice quantity').optional(),
        client_id: uuid.optional(),
        client_po_number: optionalText('Batch-wise Order number', 60).optional(),
        client_po_date: isoDate('Batch-wise Order date').nullable().optional(),
        engagement_order: optionalText('Engagement Order', 200).optional(),
        /* Needed for a new student count, or a reference that replaces another. */
        reason: reason.optional(),
        ...numberAndDate,
      })
      .strict(),
  },
  async (c) => {
    const { expected_total, ...changes } = c.body;
    const user = userOf(c.res);
    if (changes.quantity !== undefined && !can(user, 'invoices.update_quantity')) throw AppError.forbidden('Changing the student count needs the permission to update invoice quantities.');
    created(c.res, await invoicesService.generate(by(c), c.params.id, expected_total, changes, can(user, 'invoices.exceed_quantity')), 'Invoice generated');
  },
);

invoicesApi.get(
  '/invoices',
  {
    auth: 'user',
    can: 'invoices.view',
    summary: 'Invoices (invoice history), newest first, with what was received and the totals of the filter',
    query: z
      .object({
        ...paging,
        search: z.string().trim().max(100).optional(),
        program_id: uuid.optional(),
        course_id: uuid.optional(),
        centre_id: uuid.optional(),
        batch_id: uuid.optional(),
        annexure_type_id: uuid.optional(),
        milestone_code: z.string().trim().toUpperCase().max(10).optional(),
        status: z.enum(['ISSUED', 'CANCELLED']).optional(),
        payment_status: z.enum(['PAYMENT_PENDING', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'CANCELLED']).optional(),
        from: isoDate('From').optional(),
        to: isoDate('To').optional(),
      })
      .strict(),
  },
  async (c) => {
    const r = await invoicesService.list(c.query);
    ok(c.res, r.data, undefined, r.meta);
  },
);

invoicesApi.get(
  '/invoices/:id',
  { auth: 'user', can: 'invoices.view', summary: 'One invoice with everything it prints', params: idParams, notFound: 'Invoice not found' },
  async (c) => ok(c.res, await invoicesService.get(c.params.id)),
);

invoicesApi.get(
  '/invoices/:id/download',
  {
    auth: 'user',
    can: 'invoices.download',
    summary: 'The Tax Invoice: the PDF exactly as it was issued, or with format=docx a Word file made from the same stored values',
    params: idParams,
    notFound: 'Invoice not found',
    query: z.object({ inline: z.enum(['true', 'false']).optional(), format: z.enum(['pdf', 'docx']).default('pdf') }).strict(),
    file: 'The invoice as PDF or Word',
  },
  async (c) => {
    if (c.query.format === 'docx') {
      const w = await invoicesService.word(c.params.id);
      await record(c, { action: 'invoice.download', entity: 'invoice', recordId: c.params.id, after: { invoice_number: w.invoice_number, format: 'Word' } });
      c.res.setHeader('Content-Type', w.mime_type);
      c.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(w.file_name)}`);
      c.res.setHeader('X-Content-Type-Options', 'nosniff');
      c.res.end(w.bytes);
      return;
    }
    const d = await invoicesService.download(c.params.id);
    await record(c, { action: c.query.inline === 'true' ? 'invoice.open' : 'invoice.download', entity: 'invoice', recordId: c.params.id, after: { invoice_number: d.invoice_number } });
    c.res.setHeader('Content-Type', d.mime_type);
    c.res.setHeader('Content-Length', String(d.size_bytes));
    c.res.setHeader('Content-Disposition', `${c.query.inline === 'true' ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(d.file_name)}`);
    c.res.setHeader('X-Content-Type-Options', 'nosniff');
    c.res.setHeader('ETag', `"${d.sha256}"`);
    await new Promise<void>((resolve, reject) => {
      d.stream.on('error', reject).on('end', resolve).pipe(c.res);
    });
  },
);

invoicesApi.get(
  '/invoices/:id/logo',
  { auth: 'user', can: 'invoices.view', summary: 'The logo printed on an invoice, as it was when it was issued', params: idParams, notFound: 'The invoice has no logo', file: 'The image' },
  async (c) => {
    const l = await invoicesService.logo(c.params.id);
    c.res.setHeader('Content-Type', l.mime_type);
    c.res.setHeader('X-Content-Type-Options', 'nosniff');
    c.res.end(l.bytes);
  },
);

invoicesApi.post(
  '/invoices/:id/cancel',
  {
    auth: 'user',
    can: 'invoices.cancel',
    summary: 'Cancels an invoice with a reason (kept with its number and PDF); the milestone can then be invoiced again (a replacement)',
    params: idParams,
    notFound: 'Invoice not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await invoicesService.cancel(by(c), c.params.id, c.body.reason), 'Invoice cancelled'),
);

invoicesApi.post(
  '/invoices/:id/regenerate',
  {
    auth: 'user',
    can: 'invoices.cancel',
    summary: 'Issues an invoice again on the present terms of its batch (its fee was changed after it was issued), with a reason: it is cancelled and a new one with a new number replaces it, all or nothing, with the old and new amounts in the log. Refused while a payment is recorded on it, or when nothing changed (also needs invoices.generate)',
    status: 201,
    params: idParams,
    notFound: 'Invoice not found',
    /* expected_total: the new total the user was shown; refused (409) when it is no longer that. */
    body: z.object({ reason, expected_total: z.string().regex(/^\d{1,12}\.\d{2}$/, 'An amount like 12500.00'), ...numberAndDate }).strict(),
  },
  async (c) => {
    if (!can(userOf(c.res), 'invoices.generate')) throw AppError.forbidden();
    created(c.res, await invoicesService.regenerate(by(c), c.params.id, c.body.reason, c.body.expected_total, { invoice_number: c.body.invoice_number, invoice_date: c.body.invoice_date }), 'Invoice regenerated');
  },
);

invoicesApi.get(
  '/invoices/:id/history',
  { auth: 'user', can: 'invoices.view_history', summary: 'What happened to an invoice: issue, cancellation, payments, quantity changes', params: idParams, notFound: 'Invoice not found' },
  async (c) => ok(c.res, await invoicesService.history(c.params.id)),
);
