import { z } from 'zod';
import { Api, by } from '../../http/api';
import { created, ok } from '../../http/respond';
import { amount, flag, idParams, isoDate, optionalText, percent, reason, uuid } from '../../http/schemas';
import { followUp } from '../batches/start';
import { financialConfigService } from './financial.service';

/* Course financial configuration (PRD §5.2). */
export const financialConfigApi = new Api('Configuration: course financials');

const fields = {
  fee_per_student: amount('Per student course fee'),
  fee_includes_gst: flag('fee_includes_gst').default(false),
  pricing_method: z.enum(['PER_CANDIDATE', 'PER_MONTH', 'PER_DAY']).default('PER_CANDIDATE'),
  billing_units: amount('Billing units').nullable().optional(),
  tax_treatment: z.enum(['TAXABLE', 'EXEMPT', 'NOT_APPLICABLE']).default('TAXABLE'),
  gst_rate: percent('GST percentage', { allowZero: true }).default('0'),
  milestone_config_set_id: uuid.nullable().optional(),
  bid_reference: optionalText('Bid reference', 200).optional(),
  effective_from: isoDate('Effective from'),
  effective_to: isoDate('Effective to').nullable().optional(),
  notes: optionalText('Notes', 2000).optional(),
};

financialConfigApi.get(
  '/financial-configs',
  {
    auth: 'user',
    can: 'financial_config.view',
    summary: 'Course financial configurations (every version), with the rate excluding GST, GST and total',
    query: z
      .object({ course_id: uuid.optional(), program_id: uuid.optional(), annexure_type_id: uuid.optional(), status: z.enum(['DRAFT', 'ACTIVE', 'INACTIVE']).optional() })
      .strict(),
  },
  async (c) => ok(c.res, await financialConfigService.list(c.query)),
);

financialConfigApi.get(
  '/financial-configs/:id',
  { auth: 'user', can: 'financial_config.view', summary: 'One financial configuration', params: idParams, notFound: 'Financial configuration not found' },
  async (c) => ok(c.res, await financialConfigService.get(c.params.id)),
);

financialConfigApi.post(
  '/financial-configs',
  {
    auth: 'user',
    can: 'financial_config.configure',
    summary: 'Creates a draft (next version for the course and Annexure)',
    status: 201,
    body: z.object({ course_id: uuid, annexure_type_id: uuid, ...fields }).strict(),
  },
  async (c) => created(c.res, await financialConfigService.create(by(c), c.body), 'Draft saved'),
);

financialConfigApi.put(
  '/financial-configs/:id',
  {
    auth: 'user',
    can: 'financial_config.configure',
    summary: 'Replaces a draft',
    params: idParams,
    notFound: 'Financial configuration not found',
    body: z.object(fields).strict(),
  },
  async (c) => ok(c.res, await financialConfigService.update(by(c), c.params.id, c.body), 'Draft saved'),
);

financialConfigApi.post(
  '/financial-configs/:id/activate',
  {
    auth: 'user',
    can: 'financial_config.activate',
    summary: 'Activates a draft; no overlap with another active version (supersede ends an older one the day before)',
    params: idParams,
    notFound: 'Financial configuration not found',
    body: z.object({ supersede: flag('supersede').optional() }).strict(),
  },
  async (c) => {
    const config = await financialConfigService.activate(by(c), c.params.id, c.body.supersede ?? false);
    const more = await followUp(by(c));
    ok(c.res, config, more ? `Configuration activated.${more}` : 'Configuration activated');
  },
);

financialConfigApi.post(
  '/financial-configs/:id/deactivate',
  {
    auth: 'user',
    can: 'financial_config.activate',
    summary: 'Deactivates an active version (existing batches keep their terms)',
    params: idParams,
    notFound: 'Financial configuration not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await financialConfigService.deactivate(by(c), c.params.id, c.body.reason), 'Configuration deactivated'),
);

financialConfigApi.post(
  '/financial-configs/:id/new-version',
  { auth: 'user', can: 'financial_config.configure', summary: 'Copies a version into a new draft', params: idParams, notFound: 'Financial configuration not found', status: 201 },
  async (c) => created(c.res, await financialConfigService.newVersion(by(c), c.params.id), 'New draft version created'),
);

financialConfigApi.delete(
  '/financial-configs/:id',
  { auth: 'user', can: 'financial_config.configure', summary: 'Deletes a draft', params: idParams, notFound: 'Financial configuration not found' },
  async (c) => {
    await financialConfigService.remove(by(c), c.params.id);
    ok(c.res, null, 'Draft deleted');
  },
);
