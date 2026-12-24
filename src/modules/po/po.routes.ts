import multer from 'multer';
import { z } from 'zod';
import { env } from '../../config/env';
import { BATCH_FIELD_KEYS } from '../../domain/po';
import { Api, by, record } from '../../http/api';
import { AppError } from '../../http/errors';
import { created, ok } from '../../http/respond';
import { flag, gstin, hasChange, idParams, isoDate, NO_CHANGE, optionalText, paging, reason, text, uuid } from '../../http/schemas';
import { PDF_MIME } from '../../pdf/kit';
import { poTemplatesService } from './po-templates.service';
import { purchaseOrdersService } from './purchase-orders.service';

/* PO template management (PRD §11.1–11.4) and PO generation, history and download (§11.5, §16). */
export const poApi = new Api('Purchase orders');

const content = z
  .object({
    title: text('Title', 2, 60).default('PURCHASE ORDER'),
    company_name: text('Company name', 2, 200),
    company_address: text('Company address', 2, 600),
    company_gstin: gstin('Company GSTIN').nullable().optional(),
    company_contact: optionalText('Company contact', 300).optional(),
    number_format: text('PO number format', 3, 60),
    recipient_name: optionalText('Addressed to', 200).optional(),
    recipient_address: optionalText('Address of the recipient', 600).optional(),
    recipient_gstin: gstin('GSTIN of the recipient').nullable().optional(),
    intro_text: optionalText('Introduction', 2000).optional(),
    batch_fields: z
      .array(z.enum(BATCH_FIELD_KEYS), { invalid_type_error: 'Batch fields must be a list' })
      .min(1, 'Choose at least one batch field')
      .refine((v) => new Set(v).size === v.length, 'Each batch field once')
      .optional(),
    show_financial_details: flag('Show financial details').optional(),
    show_gst: flag('Show GST').optional(),
    show_milestone_schedule: flag('Show the milestone schedule').optional(),
    terms_and_conditions: optionalText('Terms and conditions', 6000).optional(),
    signatory_name: optionalText('Signatory name', 120).optional(),
    signatory_designation: optionalText('Signatory designation', 120).optional(),
    footer_text: optionalText('Footer', 500).optional(),
    notes: optionalText('Notes', 2000).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if ((v.recipient_address || v.recipient_gstin) && !v.recipient_name)
      ctx.addIssue({ code: 'custom', path: ['recipient_name'], message: 'Give the name the PO is addressed to' });
  });

const sendPdf = (res: import('express').Response, bytes: Buffer, fileName: string, inline: boolean) => {
  res.setHeader('Content-Type', PDF_MIME);
  res.setHeader('Content-Length', String(bytes.length));
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.end(bytes);
};

/* ── Templates ─────────────────────────────────────────────────────────────────────────────────────────────────────── */
poApi.get(
  '/po-templates',
  {
    auth: 'user',
    can: 'po_templates.view',
    summary: 'PO templates, with the active version of each',
    query: z.object({ search: z.string().trim().max(100).optional(), status: z.enum(['ACTIVE', 'NONE_ACTIVE']).optional() }).strict(),
  },
  async (c) => ok(c.res, await poTemplatesService.list(c.query)),
);

poApi.get(
  '/po-templates/applicable',
  {
    auth: 'user',
    can: ['po_templates.view', 'purchase_orders.generate'],
    summary: "The template version a PO of the batch would use now (null when none applies)",
    query: z.object({ batch_id: uuid }).strict(),
  },
  async (c) => ok(c.res, await poTemplatesService.applicable(c.query.batch_id)),
);

poApi.post(
  '/po-templates',
  {
    auth: 'user',
    can: 'po_templates.configure',
    summary: 'Creates a template and its first version (a draft). Scope: an Annexure and / or a program, or both empty for everything',
    status: 201,
    body: z
      .object({
        code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,30}$/, 'Code: 2 to 30 letters, digits, - or _'),
        name: text('Template name', 2, 120),
        description: optionalText('Description', 1000).optional(),
        annexure_type_id: uuid.nullable().optional(),
        program_id: uuid.nullable().optional(),
        content,
      })
      .strict(),
  },
  async (c) => created(c.res, await poTemplatesService.create(by(c), c.body), 'PO template created'),
);

poApi.get(
  '/po-templates/:id',
  { auth: 'user', can: 'po_templates.view', summary: 'One template with its versions', params: idParams, notFound: 'PO template not found' },
  async (c) => ok(c.res, await poTemplatesService.get(c.params.id)),
);

poApi.patch(
  '/po-templates/:id',
  {
    auth: 'user',
    can: 'po_templates.configure',
    summary: 'Renames a template (its code and scope never change)',
    params: idParams,
    notFound: 'PO template not found',
    body: z
      .object({ name: text('Template name', 2, 120).optional(), description: optionalText('Description', 1000).optional() })
      .strict()
      .refine(hasChange, NO_CHANGE),
  },
  async (c) => ok(c.res, await poTemplatesService.update(by(c), c.params.id, c.body), 'PO template saved'),
);

poApi.delete(
  '/po-templates/:id',
  {
    auth: 'user',
    can: 'po_templates.configure',
    summary: 'Removes a template that has no active version (kept for the POs made with it)',
    params: idParams,
    notFound: 'PO template not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => {
    await poTemplatesService.remove(by(c), c.params.id, c.body.reason);
    ok(c.res, null, 'PO template removed');
  },
);

poApi.get(
  '/po-templates/:id/history',
  { auth: 'user', can: 'po_templates.view_history', summary: 'Activations, deactivations and changes of a template', params: idParams, notFound: 'PO template not found' },
  async (c) => ok(c.res, await poTemplatesService.history(c.params.id)),
);

poApi.post(
  '/po-templates/:id/versions',
  {
    auth: 'user',
    can: 'po_templates.configure',
    summary: 'A new draft version, copied from the latest version or from the one given',
    status: 201,
    params: idParams,
    notFound: 'PO template not found',
    body: z.object({ from_version_id: uuid.optional() }).strict(),
  },
  async (c) => created(c.res, await poTemplatesService.newVersion(by(c), c.params.id, c.body.from_version_id), 'Draft version created'),
);

/* ── Versions ──────────────────────────────────────────────────────────────────────────────────────────────────────── */
poApi.get(
  '/po-template-versions/:id',
  { auth: 'user', can: 'po_templates.view', summary: 'One template version', params: idParams, notFound: 'Template version not found' },
  async (c) => ok(c.res, await poTemplatesService.getVersion(c.params.id)),
);

poApi.put(
  '/po-template-versions/:id',
  {
    auth: 'user',
    can: 'po_templates.configure',
    summary: 'Replaces the content of a draft version',
    params: idParams,
    notFound: 'Template version not found',
    body: content,
  },
  async (c) => ok(c.res, await poTemplatesService.updateVersion(by(c), c.params.id, c.body), 'Draft version saved'),
);

poApi.delete(
  '/po-template-versions/:id',
  { auth: 'user', can: 'po_templates.configure', summary: 'Deletes a draft version (never activated)', params: idParams, notFound: 'Template version not found' },
  async (c) => {
    await poTemplatesService.removeVersion(by(c), c.params.id);
    ok(c.res, null, 'Draft version deleted');
  },
);

poApi.post(
  '/po-template-versions/:id/activate',
  {
    auth: 'user',
    can: 'po_templates.activate',
    summary: 'Activates a version; the version active for the same scope (if any) is deactivated. Recorded',
    params: idParams,
    notFound: 'Template version not found',
    body: z.object({ reason: optionalText('Reason', 1000).optional() }).strict(),
  },
  async (c) => ok(c.res, await poTemplatesService.activate(by(c), c.params.id, c.body.reason ?? null), 'Template version activated'),
);

poApi.post(
  '/po-template-versions/:id/deactivate',
  {
    auth: 'user',
    can: 'po_templates.activate',
    summary: 'Deactivates the active version (no template then applies to its scope until another is activated). Recorded',
    params: idParams,
    notFound: 'Template version not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await poTemplatesService.deactivate(by(c), c.params.id, c.body.reason), 'Template version deactivated'),
);

const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: Math.min(env.UPLOAD_MAX_MB, 2) * 1024 * 1024, files: 1, fields: 2 } });

poApi.post(
  '/po-template-versions/:id/logo',
  {
    auth: 'user',
    can: 'po_templates.configure',
    summary: 'Sets the logo of a draft version (PNG or JPG, at most 2 MB)',
    params: idParams,
    notFound: 'Template version not found',
    multipart: { receive: logoUpload.single('file'), description: 'Field: `file` (the logo image)' },
  },
  async (c) => {
    if (!c.req.file) throw AppError.validation([{ field: 'file', message: 'Choose an image' }]);
    ok(c.res, await poTemplatesService.setLogo(by(c), c.params.id, c.req.file), 'Logo saved');
  },
);

poApi.delete(
  '/po-template-versions/:id/logo',
  { auth: 'user', can: 'po_templates.configure', summary: 'Removes the logo of a draft version', params: idParams, notFound: 'Template version not found' },
  async (c) => ok(c.res, await poTemplatesService.removeLogo(by(c), c.params.id), 'Logo removed'),
);

poApi.get(
  '/po-template-versions/:id/logo',
  { auth: 'user', can: 'po_templates.view', summary: 'The logo of a version', params: idParams, notFound: 'Template version not found', file: 'The image' },
  async (c) => {
    const l = await poTemplatesService.logo(c.params.id);
    c.res.setHeader('Content-Type', l.mime_type);
    c.res.setHeader('X-Content-Type-Options', 'nosniff');
    c.res.end(l.bytes);
  },
);

poApi.get(
  '/po-template-versions/:id/preview',
  {
    auth: 'user',
    can: 'po_templates.view',
    summary: 'A preview PDF of a version, with example values or those of an approved batch (not stored, not numbered)',
    params: idParams,
    notFound: 'Template version not found',
    query: z.object({ batch_id: uuid.optional() }).strict(),
    file: 'The preview PDF',
  },
  async (c) => sendPdf(c.res, await poTemplatesService.preview(c.params.id, c.query.batch_id), 'po-preview.pdf', true),
);

/* ── Purchase orders ───────────────────────────────────────────────────────────────────────────────────────────────── */
poApi.get(
  '/purchase-orders',
  {
    auth: 'user',
    can: 'purchase_orders.view',
    summary: 'Purchase orders (PO history), newest first',
    query: z
      .object({
        ...paging,
        search: z.string().trim().max(100).optional(),
        program_id: uuid.optional(),
        course_id: uuid.optional(),
        centre_id: uuid.optional(),
        batch_id: uuid.optional(),
        annexure_type_id: uuid.optional(),
        status: z.enum(['ISSUED', 'CANCELLED']).optional(),
        from: isoDate('From').optional(),
        to: isoDate('To').optional(),
      })
      .strict(),
  },
  async (c) => {
    const r = await purchaseOrdersService.list(c.query);
    ok(c.res, r.data, undefined, r.meta);
  },
);

poApi.post(
  '/batches/:id/purchase-orders',
  {
    auth: 'user',
    can: 'purchase_orders.generate',
    summary: 'Generates the PO of an approved batch with the active template that applies (number, PDF, stored)',
    status: 201,
    params: idParams,
    notFound: 'Batch not found',
  },
  async (c) => created(c.res, await purchaseOrdersService.generate(by(c), c.params.id), 'Purchase order generated'),
);

poApi.get(
  '/batches/:id/purchase-orders',
  { auth: 'user', can: 'purchase_orders.view', summary: 'The POs of a batch, newest first', params: idParams, notFound: 'Batch not found' },
  async (c) => ok(c.res, await purchaseOrdersService.forBatch(c.params.id)),
);

poApi.get(
  '/purchase-orders/:id',
  { auth: 'user', can: 'purchase_orders.view', summary: 'One PO with everything it prints', params: idParams, notFound: 'Purchase order not found' },
  async (c) => ok(c.res, await purchaseOrdersService.get(c.params.id)),
);

poApi.get(
  '/purchase-orders/:id/download',
  {
    auth: 'user',
    can: 'purchase_orders.download',
    summary: 'The PO PDF exactly as it was generated',
    params: idParams,
    notFound: 'Purchase order not found',
    query: z.object({ inline: z.enum(['true', 'false']).optional() }).strict(),
    file: 'The PO PDF',
  },
  async (c) => {
    const d = await purchaseOrdersService.download(c.params.id);
    await record(c, { action: c.query.inline === 'true' ? 'purchase_order.open' : 'purchase_order.download', entity: 'purchase_order', recordId: c.params.id, after: { po_number: d.po_number } });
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

poApi.post(
  '/purchase-orders/:id/cancel',
  {
    auth: 'user',
    can: 'purchase_orders.cancel',
    summary: 'Cancels a PO with a reason (kept with its number and PDF); a new PO can then be generated',
    params: idParams,
    notFound: 'Purchase order not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await purchaseOrdersService.cancel(by(c), c.params.id, c.body.reason), 'Purchase order cancelled'),
);
