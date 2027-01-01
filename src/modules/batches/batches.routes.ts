import { z } from 'zod';
import { Api, by } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { created, ok } from '../../http/respond';
import { amount, flag, hasChange, idParams, isoDate, NO_CHANGE, optionalText, paging, percent, positiveInt, queryFlag, reason, text, uuid } from '../../http/schemas';
import { batchMilestonesService } from './batch-milestones.service';
import { followUp } from './start';
import { batchesService, conflictsService } from './batches.service';
import { suggestedBatchOrder, suggestedOrder } from './engagement';
import { database } from '../../db/database';

/* Batch management (PRD §4), a batch's milestones (§19) and the review of API differences (§4.6). */
export const batchesApi = new Api('Batches');

/* The fee of one batch alone, in a change of its configuration and when it is configured (lobby.routes.ts). */
export const oneBatchFee = z
  .object({
    fee_per_student: amount('Per student course fee'),
    fee_includes_gst: flag('fee_includes_gst').default(false),
    tax_treatment: z.enum(['TAXABLE', 'EXEMPT', 'NOT_APPLICABLE']).default('TAXABLE'),
    gst_rate: percent('GST percentage', { allowZero: true }).default('0'),
    bid_reference: optionalText('Bid reference', 200).optional(),
    pricing_method: z.enum(['PER_CANDIDATE', 'PER_MONTH', 'PER_DAY']).optional(),
    billing_units: amount('Billing units').nullable().optional(),
  })
  .strict();

const approvedQuantity = z
  .number({ invalid_type_error: 'Approved candidates must be a number' })
  .int('Approved candidates must be a whole number')
  .min(0, 'Approved candidates cannot be negative')
  .nullable();

const fields = {
  program_id: uuid,
  course_id: uuid,
  centre_id: uuid.nullable().optional(),
  name: text('Batch name', 1, 200),
  batch_quantity: positiveInt('Batch quantity'),
  approved_quantity: approvedQuantity.optional(),
  start_date: isoDate('Batch start date'),
  end_date: isoDate('Batch end date'),
  annexure_type_id: uuid,
  client_po_number: optionalText('Client PO number', 60).optional(),
  client_po_line_item: optionalText('Client PO line item', 20).optional(),
  client_po_date: isoDate('Client PO date').nullable().optional(),
  /* Printed on its invoices; empty = the one of the client. */
  engagement_order: optionalText('Engagement order', 200).optional(),
  client_id: uuid.nullable().optional(),
  remarks: optionalText('Remarks', 2000).optional(),
};

batchesApi.get(
  '/batches',
  {
    auth: 'user',
    can: 'batches.view',
    summary: 'Batches, newest start date first, with their milestones in short',
    query: z
      .object({
        ...paging,
        search: z.string().trim().max(100).optional(),
        program_id: uuid.optional(),
        course_id: uuid.optional(),
        centre_id: uuid.optional(),
        annexure_type_id: uuid.optional(),
        status: z.enum(['DRAFT', 'APPROVED', 'CANCELLED']).optional(),
        source: z.enum(['API', 'MANUAL']).optional(),
        conflicts: queryFlag.optional(),
      })
      .strict(),
  },
  async (c) => {
    const r = await batchesService.list(c.query);
    ok(c.res, r.data, undefined, r.meta);
  },
);

batchesApi.get(
  '/batches/engagement-order',
  {
    auth: 'user',
    can: 'batches.view',
    summary: 'The engagement order to fill in for a batch of this client (none = the default client): the client\'s, else the last one entered; and the last Batch-wise Order entered, with its date',
    query: z.object({ client_id: uuid.optional() }).strict(),
  },
  async (c) => ok(c.res, { ...(await suggestedOrder(database(), c.query.client_id ?? null)), batch_order: await suggestedBatchOrder(database()) }),
);

batchesApi.get(
  '/batches/:id',
  { auth: 'user', can: 'batches.view', summary: 'One batch: its terms, milestones and open API differences', params: idParams, notFound: 'Batch not found' },
  async (c) => ok(c.res, await batchesService.get(c.params.id)),
);

batchesApi.post(
  '/batches',
  {
    auth: 'user',
    can: 'batches.create',
    summary: 'Creates a batch by hand (manual fallback when the API is not available); it starts as a draft',
    status: 201,
    /* Without an Annexure the batch takes the one configured for its course. */
    body: z.object({ ...fields, annexure_type_id: uuid.optional() }).strict(),
  },
  async (c) => created(c.res, await batchesService.create(by(c), c.body), 'Batch saved as draft'),
);

batchesApi.patch(
  '/batches/:id',
  {
    auth: 'user',
    can: 'batches.edit',
    summary:
      'Changes a batch. After approval only the name, centre, approved candidates, dates, client, client PO number / line item and remarks can change, with a reason; once its invoicing is configured also the Annexure, while no invoice is issued (needs financial_config.activate), with the fee its course has under it',
    params: idParams,
    notFound: 'Batch not found',
    body: z
      .object({
        program_id: uuid.optional(),
        course_id: uuid.optional(),
        centre_id: fields.centre_id,
        name: fields.name.optional(),
        batch_quantity: fields.batch_quantity.optional(),
        approved_quantity: approvedQuantity.optional(),
        start_date: fields.start_date.optional(),
        end_date: fields.end_date.optional(),
        annexure_type_id: uuid.optional(),
        client_po_number: fields.client_po_number,
        client_po_line_item: fields.client_po_line_item,
        client_po_date: fields.client_po_date,
        engagement_order: fields.engagement_order,
        client_id: fields.client_id,
        remarks: fields.remarks,
        reason: reason.optional(),
      })
      .strict()
      .refine(({ reason: _r, ...rest }) => hasChange(rest), NO_CHANGE),
  },
  async (c) => {
    const { reason: why, ...body } = c.body;
    const b = await batchesService.update(by(c), c.params.id, body, why, can(userOf(c.res), 'financial_config.activate'));
    /* One that has started elsewhere and now misses nothing goes on at once. */
    const more = b.status === 'DRAFT' ? await followUp(by(c)) : '';
    ok(c.res, more ? await batchesService.get(c.params.id) : b, more ? `Batch updated.${more}` : 'Batch updated');
  },
);

batchesApi.post(
  '/batches/:id/approve',
  {
    auth: 'user',
    can: 'batches.approve',
    summary:
      'Approves a complete draft; one from the API only once it is configured in Started Courses. Its financial workflow starts at once when the course has an active financial configuration and milestone set on the start date',
    params: idParams,
    notFound: 'Batch not found',
  },
  async (c) => {
    const r = await batchesService.approve(by(c), c.params.id);
    ok(c.res, r, r.financial.initialized ? 'Batch approved; milestones created' : `Batch approved. Milestones not created yet: ${r.financial.problem}`);
  },
);

batchesApi.post(
  '/batches/:id/cancel',
  {
    auth: 'user',
    can: 'batches.cancel',
    summary: 'Cancels a batch, with a reason; it stays in the history',
    params: idParams,
    notFound: 'Batch not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await batchesService.cancel(by(c), c.params.id, c.body.reason), 'Batch cancelled'),
);

batchesApi.delete(
  '/batches/:id',
  { auth: 'user', can: 'batches.delete', summary: 'Deletes a draft batch (an approved batch is cancelled instead)', params: idParams, notFound: 'Batch not found' },
  async (c) => {
    await batchesService.remove(by(c), c.params.id);
    ok(c.res, null, 'Draft batch deleted');
  },
);

batchesApi.post(
  '/batches/:id/initialize',
  {
    auth: 'user',
    can: 'batches.approve',
    summary: 'Starts the financial workflow of an approved batch whose configurations were missing at approval',
    params: idParams,
    notFound: 'Batch not found',
  },
  async (c) => ok(c.res, await batchesService.initialize(by(c), c.params.id), 'Milestones created'),
);

batchesApi.post(
  '/batches/:id/revise-terms',
  {
    auth: 'user',
    can: 'financial_config.activate',
    summary:
      'Changes the configuration of a batch whose invoicing is already configured, with a reason (new snapshot revision): to another Annexure (invoices already issued are cancelled with it when cancel_invoices names every one of them, which needs invoices.cancel and no payment on them; else only while none is issued), to another row of the Annexure table (null = the terms of the whole Annexure), or to another fee, of this batch alone, with its pricing (needs financial_config.configure); course_fee = back to the fee of its course. The batch keeps its payment terms under the same Annexure and row; newest_terms = take those in force now. engagement_order (needs batches.edit): alone, it leaves the terms as they are. Without either, a batch with a fee of its own keeps it under the same Annexure. Milestones with an invoice keep their terms, unless reissue_invoices names every issued invoice (needs invoices.cancel and invoices.generate, and no payment on them): each is cancelled and a new one issued on the new terms, all or nothing',
    params: idParams,
    notFound: 'Batch not found',
    body: z
      .object({
        reason,
        annexure_type_id: uuid.optional(),
        annexure_row_id: uuid.nullable().optional(),
        fee: oneBatchFee.optional(),
        engagement_order: optionalText('Engagement order', 200).optional(),
        course_fee: flag('course_fee').optional(),
        newest_terms: flag('newest_terms').optional(),
        cancel_invoices: z.array(uuid).min(1).max(100).optional(),
        reissue_invoices: z.array(uuid).min(1).max(100).optional(),
      })
      .strict()
      .refine((v) => !(v.fee && v.course_fee), { path: ['course_fee'], message: 'Give a fee for this batch or take the fee of the course, not both' }),
  },
  async (c) => {
    if (c.body.fee && !can(userOf(c.res), 'financial_config.configure')) throw AppError.forbidden();
    if (c.body.engagement_order !== undefined && !can(userOf(c.res), 'batches.edit')) throw AppError.forbidden();
    if ((c.body.cancel_invoices || c.body.reissue_invoices) && !can(userOf(c.res), 'invoices.cancel')) throw AppError.forbidden();
    if (c.body.reissue_invoices && !can(userOf(c.res), 'invoices.generate')) throw AppError.forbidden();
    const b = await batchesService.revise(by(c), c.params.id, c.body);
    ok(c.res, b, c.body.reissue_invoices ? `Configuration of the batch changed. Issued again: ${b.invoices.map((i) => i.invoice_number).join(', ')}.` : 'Configuration of the batch changed.');
  },
);

batchesApi.get(
  '/batches/:id/history',
  { auth: 'user', can: 'batches.view_history', summary: 'Change history of the batch, its milestones, verifications and API differences', params: idParams, notFound: 'Batch not found' },
  async (c) => {
    await batchesService.get(c.params.id);
    ok(c.res, await batchesService.history(c.params.id));
  },
);

/* ── Milestones of a batch ─────────────────────────────────────────────────────────────────────────────────────────── */
batchesApi.get(
  '/batches/:id/milestones',
  { auth: 'user', can: 'batches.view', summary: 'The batch\'s milestones: expected date, status, invoice quantity and what still blocks invoicing', params: idParams, notFound: 'Batch not found' },
  async (c) => {
    await batchesService.get(c.params.id);
    ok(c.res, await batchMilestonesService.list(c.params.id));
  },
);

batchesApi.post(
  '/batch-milestones/:id/not-eligible',
  {
    auth: 'user',
    can: 'verifications.mark_not_eligible',
    summary: 'Marks a milestone Not Eligible (it is no longer counted as receivable), with a reason',
    params: idParams,
    notFound: 'Milestone not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await batchMilestonesService.setNotEligible(by(c), c.params.id, true, c.body.reason), 'Milestone marked Not Eligible'),
);

batchesApi.post(
  '/batch-milestones/:id/eligible-again',
  {
    auth: 'user',
    can: 'verifications.mark_not_eligible',
    summary: 'Takes back a Not Eligible mark, with a reason',
    params: idParams,
    notFound: 'Milestone not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await batchMilestonesService.setNotEligible(by(c), c.params.id, false, c.body.reason), 'Milestone is eligible again'),
);

/* ── Differences between the API and SARTHI ────────────────────────────────────────────────────────────────────────── */
batchesApi.get(
  '/batch-conflicts',
  {
    auth: 'user',
    can: 'batches.view',
    summary: 'API values that differ from the values SARTHI keeps, waiting for review',
    query: z.object({ status: z.enum(['OPEN', 'ACCEPTED', 'DISMISSED']).optional(), batch_id: uuid.optional() }).strict(),
  },
  async (c) => ok(c.res, await conflictsService.list(c.query)),
);

for (const [action, accept] of [['accept', true], ['dismiss', false]] as const)
  batchesApi.post(
    `/batch-conflicts/:id/${action}`,
    {
      auth: 'user',
      can: 'batches.edit',
      summary: accept ? 'Takes the API value into the batch' : 'Keeps the SARTHI value and closes the difference',
      params: idParams,
      notFound: 'Conflict not found',
      body: z.object({ note: text('Note', 3, 1000) }).strict(),
    },
    async (c) => ok(c.res, await conflictsService.resolve(by(c), c.params.id, accept, c.body.note), accept ? 'API value taken' : 'Difference dismissed'),
  );
