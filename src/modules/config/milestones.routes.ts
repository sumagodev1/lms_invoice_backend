import { z } from 'zod';
import { DATE_METHODS, ELIGIBILITY_TYPES, VERIFICATION_KINDS } from '../../domain/milestones/types';
import { Api, by } from '../../http/api';
import { created, ok } from '../../http/respond';
import { flag, idParams, isoDate, optionalText, percent, reason, text, uuid } from '../../http/schemas';
import { milestoneConfigService } from './milestones.service';

/* Milestone configuration (PRD §6.4). */
export const milestoneConfigApi = new Api('Configuration: milestones');

const item = z
  .object({
    sequence: z.number().int().min(1).max(20),
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{1,10}$/, 'Code: up to 10 capital letters, digits or _'),
    name: text('Milestone name', 2, 150),
    description: optionalText('Description', 1000).optional().default(null),
    percentage: percent('Percentage'),
    eligibility_type: z.enum(ELIGIBILITY_TYPES),
    eligibility_condition: text('Eligibility condition', 3, 1000),
    date_method: z.enum(DATE_METHODS),
    date_value: z
      .union([z.string(), z.number()])
      .transform((v) => String(v).trim())
      .refine((v) => /^-?\d{1,4}(\.\d{1,2})?$/.test(v), 'Must be a number with at most 2 decimals')
      .nullable()
      .optional()
      .default(null),
    fixed_date: isoDate('Fixed date').nullable().optional().default(null),
    required_verifications: z.array(z.enum(VERIFICATION_KINDS)).max(7).default([]),
    required_documents: z
      .array(z.object({ code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,40}$/, 'Document code: capital letters, digits or _'), label: text('Document label', 2, 120) }).strict())
      .max(20)
      .default([]),
    requires_approval: flag('requires_approval').default(true),
    placement_threshold: percent('Placement threshold').nullable().optional().default(null),
    not_payable_after_days: z.number().int().positive('Not payable after must be a positive number of days').max(3650).nullable().optional().default(null),
    payment_terms_days: z.number().int().min(0, 'Payment terms cannot be negative').max(365).nullable().optional().default(null),
  })
  .strict();

const setFields = {
  name: text('Name', 2, 150),
  effective_from: isoDate('Effective from'),
  effective_to: isoDate('Effective to').nullable().optional(),
  notes: optionalText('Notes', 2000).optional(),
  items: z.array(item).min(1, 'Add at least one milestone').max(20),
};

const VIEW = ['milestone_config.view', 'financial_config.view'] as const;

milestoneConfigApi.get(
  '/milestone-configs',
  {
    auth: 'user',
    can: [...VIEW],
    summary: 'Milestone configurations with their milestones',
    query: z
      .object({ annexure_type_id: uuid.optional(), status: z.enum(['DRAFT', 'ACTIVE', 'INACTIVE']).optional(), program_id: uuid.optional(), course_id: uuid.optional() })
      .strict(),
  },
  async (c) => ok(c.res, await milestoneConfigService.list(c.query)),
);

milestoneConfigApi.get(
  '/milestone-configs/:id',
  { auth: 'user', can: [...VIEW], summary: 'One milestone configuration, with what stops its activation', params: idParams, notFound: 'Milestone configuration not found' },
  async (c) => ok(c.res, await milestoneConfigService.get(c.params.id)),
);

milestoneConfigApi.post(
  '/milestone-configs',
  {
    auth: 'user',
    can: 'milestone_config.configure',
    summary: 'Creates a draft milestone configuration (next version of its scope)',
    status: 201,
    body: z.object({ annexure_type_id: uuid, program_id: uuid.nullable().optional(), course_id: uuid.nullable().optional(), ...setFields }).strict(),
  },
  async (c) => created(c.res, await milestoneConfigService.create(by(c), c.body as never), 'Draft saved'),
);

milestoneConfigApi.put(
  '/milestone-configs/:id',
  {
    auth: 'user',
    can: 'milestone_config.configure',
    summary: 'Replaces a draft (fields and milestones)',
    params: idParams,
    notFound: 'Milestone configuration not found',
    body: z.object(setFields).strict(),
  },
  async (c) => ok(c.res, await milestoneConfigService.update(by(c), c.params.id, c.body as never), 'Draft saved'),
);

milestoneConfigApi.post(
  '/milestone-configs/:id/activate',
  {
    auth: 'user',
    can: 'milestone_config.activate',
    summary: 'Activates a draft (totals 100%, Annexure rules); supersede ends an older overlapping version the day before',
    params: idParams,
    notFound: 'Milestone configuration not found',
    body: z.object({ supersede: flag('supersede').optional() }).strict(),
  },
  async (c) => ok(c.res, await milestoneConfigService.activate(by(c), c.params.id, c.body.supersede ?? false), 'Configuration activated'),
);

milestoneConfigApi.post(
  '/milestone-configs/:id/deactivate',
  {
    auth: 'user',
    can: 'milestone_config.activate',
    summary: 'Deactivates an active configuration (existing batches keep their terms)',
    params: idParams,
    notFound: 'Milestone configuration not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await milestoneConfigService.deactivate(by(c), c.params.id, c.body.reason), 'Configuration deactivated'),
);

milestoneConfigApi.post(
  '/milestone-configs/:id/new-version',
  { auth: 'user', can: 'milestone_config.configure', summary: 'Copies a configuration into a new draft version', params: idParams, notFound: 'Milestone configuration not found', status: 201 },
  async (c) => created(c.res, await milestoneConfigService.newVersion(by(c), c.params.id), 'New draft version created'),
);

milestoneConfigApi.delete(
  '/milestone-configs/:id',
  { auth: 'user', can: 'milestone_config.configure', summary: 'Deletes a draft', params: idParams, notFound: 'Milestone configuration not found' },
  async (c) => {
    await milestoneConfigService.remove(by(c), c.params.id);
    ok(c.res, null, 'Draft deleted');
  },
);
