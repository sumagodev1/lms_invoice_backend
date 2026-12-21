import multer from 'multer';
import { z } from 'zod';
import { env } from '../../config/env';
import { Api, by } from '../../http/api';
import { AppError } from '../../http/errors';
import { created, ok } from '../../http/respond';
import { flag, gstin, idParams, optionalText, pan, queryFlag, text } from '../../http/schemas';
import { clientsService, companyProfilesService } from './billing.service';

/* Company profiles (the seller on tax invoices) and clients (Bill To), PRD §10.2, §10.3, §10.8, §10.9. */
export const billingApi = new Api('Billing parties');

const stateCode = z
  .string({ required_error: 'GST state code is required' })
  .trim()
  .regex(/^[0-9]{2}$/, 'GST state code: two digits (e.g. 27 for Maharashtra)');

const gstinMatchesState = (v: { gstin?: string | null; state_code: string }, ctx: z.RefinementCtx) => {
  if (v.gstin && v.gstin.slice(0, 2) !== v.state_code)
    ctx.addIssue({ code: 'custom', path: ['gstin'], message: 'The GSTIN must start with the GST state code' });
};

const company = z
  .object({
    name: text('Company name', 2, 200),
    address: text('Registered address', 2, 600),
    state: text('State', 2, 60),
    state_code: stateCode,
    country: text('Country', 2, 60).default('India'),
    gstin: gstin('GSTIN').optional(),
    pan: pan('PAN').optional(),
    email: optionalText('Email', 200).optional(),
    phone: optionalText('Phone', 40).optional(),
    bank_name: optionalText('Bank name', 120).optional(),
    bank_account_name: optionalText('Account name', 200).optional(),
    bank_account_number: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z.string().trim().regex(/^[0-9A-Za-z]{6,34}$/, 'Account number: 6 to 34 letters or digits').nullable(),
    ).optional(),
    bank_ifsc: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'IFSC code: 11 characters, e.g. SBIN0001234').nullable(),
    ).optional(),
    bank_branch: optionalText('Branch', 200).optional(),
    signatory_name: optionalText('Signatory name', 120).optional(),
    signatory_designation: optionalText('Signatory designation', 120).optional(),
    is_active: flag('Active').optional(),
  })
  .strict()
  .superRefine(gstinMatchesState);

const client = z
  .object({
    name: text('Client name', 2, 200),
    billing_address: text('Billing address', 2, 600),
    state: text('State', 2, 60),
    state_code: stateCode,
    country: text('Country', 2, 60).default('India'),
    gstin: gstin('GST number').optional(),
    buyer_name: optionalText('Buyer name', 200).optional(),
    vendor_code: optionalText('Vendor code', 60).optional(),
    /* The client's order that engages the seller, as printed: "WO/2026-27/01 dated 01/12/2026". */
    engagement_order: optionalText('Engagement order', 200).optional(),
    is_active: flag('Active').optional(),
  })
  .strict()
  .superRefine(gstinMatchesState);

const listQuery = z.object({ active: queryFlag.optional() }).strict();

/* ── Company profiles ──────────────────────────────────────────────────────────────────────────────────────────────── */
billingApi.get(
  '/company-profiles',
  { auth: 'user', can: 'settings.view', summary: 'Company profiles (the seller on tax invoices), the default first', query: listQuery },
  async (c) => ok(c.res, await companyProfilesService.list(c.query)),
);
billingApi.post(
  '/company-profiles',
  { auth: 'user', can: 'settings.configure', summary: 'Adds a company profile (the first one becomes the default)', status: 201, body: company },
  async (c) => created(c.res, await companyProfilesService.create(by(c), c.body), 'Company profile saved'),
);
billingApi.get(
  '/company-profiles/:id',
  { auth: 'user', can: 'settings.view', summary: 'One company profile', params: idParams, notFound: 'Company profile not found' },
  async (c) => ok(c.res, await companyProfilesService.get(c.params.id)),
);
billingApi.put(
  '/company-profiles/:id',
  { auth: 'user', can: 'settings.configure', summary: 'Replaces a company profile (invoices already issued keep what they printed)', params: idParams, notFound: 'Company profile not found', body: company },
  async (c) => ok(c.res, await companyProfilesService.update(by(c), c.params.id, c.body), 'Company profile saved'),
);
billingApi.post(
  '/company-profiles/:id/make-default',
  { auth: 'user', can: 'settings.configure', summary: 'Makes a company profile the seller of new invoices', params: idParams, notFound: 'Company profile not found' },
  async (c) => ok(c.res, await companyProfilesService.makeDefault(by(c), c.params.id), 'Default company profile changed'),
);

const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: Math.min(env.UPLOAD_MAX_MB, 2) * 1024 * 1024, files: 1, fields: 2 } });
billingApi.post(
  '/company-profiles/:id/logo',
  {
    auth: 'user',
    can: 'settings.configure',
    summary: 'Sets the logo printed on new invoices (PNG or JPG, at most 2 MB)',
    params: idParams,
    notFound: 'Company profile not found',
    multipart: { receive: logoUpload.single('file'), description: 'Field: `file` (the logo image)' },
  },
  async (c) => {
    if (!c.req.file) throw AppError.validation([{ field: 'file', message: 'Choose an image' }]);
    ok(c.res, await companyProfilesService.setLogo(by(c), c.params.id, c.req.file), 'Logo saved');
  },
);
billingApi.delete(
  '/company-profiles/:id/logo',
  { auth: 'user', can: 'settings.configure', summary: 'Removes the logo (from new invoices)', params: idParams, notFound: 'Company profile not found' },
  async (c) => ok(c.res, await companyProfilesService.removeLogo(by(c), c.params.id), 'Logo removed'),
);
billingApi.get(
  '/company-profiles/:id/logo',
  { auth: 'user', can: 'settings.view', summary: 'The logo of a company profile', params: idParams, notFound: 'Company profile not found', file: 'The image' },
  async (c) => {
    const l = await companyProfilesService.logo(c.params.id);
    c.res.setHeader('Content-Type', l.mime_type);
    c.res.setHeader('X-Content-Type-Options', 'nosniff');
    c.res.end(l.bytes);
  },
);

/* ── Clients ───────────────────────────────────────────────────────────────────────────────────────────────────────── */
billingApi.get(
  '/clients',
  { auth: 'user', can: ['settings.view', 'batches.view'], summary: 'Clients (Bill To), the default first', query: listQuery },
  async (c) => ok(c.res, await clientsService.list(c.query)),
);
billingApi.post(
  '/clients',
  { auth: 'user', can: 'settings.configure', summary: 'Adds a client (the first one becomes the default)', status: 201, body: client },
  async (c) => created(c.res, await clientsService.create(by(c), c.body), 'Client saved'),
);
billingApi.get(
  '/clients/:id',
  { auth: 'user', can: ['settings.view', 'batches.view'], summary: 'One client', params: idParams, notFound: 'Client not found' },
  async (c) => ok(c.res, await clientsService.get(c.params.id)),
);
billingApi.put(
  '/clients/:id',
  { auth: 'user', can: 'settings.configure', summary: 'Replaces a client (invoices already issued keep what they printed)', params: idParams, notFound: 'Client not found', body: client },
  async (c) => ok(c.res, await clientsService.update(by(c), c.params.id, c.body), 'Client saved'),
);
billingApi.post(
  '/clients/:id/make-default',
  { auth: 'user', can: 'settings.configure', summary: 'Makes a client the one billed when a batch names none', params: idParams, notFound: 'Client not found' },
  async (c) => ok(c.res, await clientsService.makeDefault(by(c), c.params.id), 'Default client changed'),
);
