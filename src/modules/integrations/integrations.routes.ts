import { z } from 'zod';
import { Api, by, record } from '../../http/api';
import { created, ok } from '../../http/respond';
import { flag, idParams, text } from '../../http/schemas';
import { MAPPABLE } from './fields';
import { integrationsService } from './integrations.service';
import { syncConfiguration } from './sync';

/* Third-party API configuration and batch synchronization (PRD §4.1–4.6). */
export const integrationsApi = new Api('Third-party API');

const dotPath = z.string().trim().max(200).regex(/^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/, 'A field path like batch.start_date');

const body = z
  .object({
    name: text('Name', 2, 120),
    base_url: z.string().trim().url('Base URL must be a URL').regex(/^https?:\/\//, 'Base URL must start with http:// or https://').max(500),
    endpoint: z.string().trim().max(500).regex(/^[^\s]*$/, 'The endpoint cannot contain spaces').refine((v) => !/^[a-z]+:/i.test(v) && !v.startsWith('//'), 'The endpoint is a path on the base URL'),
    http_method: z.enum(['GET', 'POST']).default('GET'),
    auth_type: z.enum(['NONE', 'API_KEY_HEADER', 'BEARER', 'BASIC']).default('NONE'),
    auth_header_name: z.string().trim().regex(/^[A-Za-z0-9-]{1,80}$/, 'Header name: letters, digits and -').nullable().optional(),
    /* Write-only; left out on an update = keep the stored credentials. */
    credentials: z
      .union([
        z.object({ key: z.string().min(1).max(2000) }).strict(),
        z.object({ token: z.string().min(1).max(4000) }).strict(),
        z.object({ username: z.string().min(1).max(200), password: z.string().min(1).max(500) }).strict(),
      ])
      .nullable()
      .optional(),
    request_params: z.record(z.union([z.string().max(500), z.number(), z.boolean(), z.null()])).default({}),
    records_path: z.union([z.literal(''), dotPath]).default(''),
    field_mapping: z.record(z.enum(MAPPABLE), dotPath).default({}),
    date_format: z.enum(['YYYY-MM-DD', 'DD-MM-YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY']).default('YYYY-MM-DD'),
    sync_frequency_minutes: z.number().int().min(1, 'At most once a minute').max(10080).nullable().optional(),
    timeout_ms: z.number().int().min(1000).max(120000).default(15000),
    auto_start: flag('auto_start').default(false),
    is_enabled: flag('is_enabled').default(false),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.auth_type === 'API_KEY_HEADER' && !v.auth_header_name)
      ctx.addIssue({ code: 'custom', path: ['auth_header_name'], message: 'Enter the header that carries the API key' });
    /* Without a batch id the fields are recognised from the first answer (recognise.ts). */
    if (v.auto_start && v.field_mapping.external_id && !v.field_mapping.started_at)
      ctx.addIssue({ code: 'custom', path: ['field_mapping', 'started_at'], message: 'Map the moment a batch started: only started batches go on by themselves' });
  });

integrationsApi.get(
  '/api-configs',
  { auth: 'user', can: 'api_config.view', summary: 'API configurations (credentials are never returned)' },
  async (c) => ok(c.res, await integrationsService.list()),
);

integrationsApi.get(
  '/api-configs/fields',
  { auth: 'user', can: 'api_config.view', summary: 'The SARTHI fields an API record can be mapped to' },
  async (c) => ok(c.res, MAPPABLE),
);

integrationsApi.get(
  '/api-configs/:id',
  { auth: 'user', can: 'api_config.view', summary: 'One API configuration', params: idParams, notFound: 'API configuration not found' },
  async (c) => ok(c.res, await integrationsService.get(c.params.id)),
);

integrationsApi.post(
  '/api-configs',
  { auth: 'user', can: 'api_config.configure', summary: 'Creates an API configuration', status: 201, body },
  async (c) => created(c.res, await integrationsService.create(by(c), c.body), 'API configuration saved'),
);

integrationsApi.put(
  '/api-configs/:id',
  { auth: 'user', can: 'api_config.configure', summary: 'Replaces an API configuration (credentials left out are kept)', params: idParams, notFound: 'API configuration not found', body },
  async (c) => ok(c.res, await integrationsService.update(by(c), c.params.id, c.body), 'API configuration saved'),
);

integrationsApi.delete(
  '/api-configs/:id',
  { auth: 'user', can: 'api_config.configure', summary: 'Removes an API configuration (its sync logs stay)', params: idParams, notFound: 'API configuration not found' },
  async (c) => {
    await integrationsService.remove(by(c), c.params.id);
    ok(c.res, null, 'API configuration removed');
  },
);

integrationsApi.post(
  '/api-configs/:id/test',
  {
    auth: 'user',
    can: 'api_config.configure',
    summary: 'Calls the API once: number of records, the field paths of one record and how the mapping reads it. Recognises the fields while there is no batch id. Saves no batch',
    params: idParams,
    notFound: 'API configuration not found',
  },
  async (c) => {
    const r = await integrationsService.test(by(c), c.params.id);
    await record(c, { action: 'api_config.test', entity: 'api_configuration', recordId: c.params.id, after: { name: r.name, answered: r.ok, records_found: r.records_found, error: r.error } });
    ok(c.res, r, r.ok ? 'The API answered' : 'The API call failed');
  },
);

integrationsApi.post(
  '/api-configs/:id/sync',
  { auth: 'user', can: 'api_config.sync', summary: 'Runs a synchronization now', params: idParams, notFound: 'API configuration not found' },
  async (c) => {
    const r = await syncConfiguration(c.params.id, 'MANUAL', by(c));
    ok(c.res, r, r.status === 'FAILED' ? `Synchronization failed: ${r.error_message}` : `Synchronization ${r.status === 'PARTIAL' ? 'partly done' : 'done'}`);
  },
);

integrationsApi.get(
  '/api-configs/:id/sync-logs',
  {
    auth: 'user',
    can: 'api_config.view',
    summary: 'Synchronization history of a configuration, newest first',
    params: idParams,
    notFound: 'API configuration not found',
    query: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).strict(),
  },
  async (c) => ok(c.res, await integrationsService.logs(c.params.id, c.query.limit)),
);

integrationsApi.get(
  '/api-sync-logs',
  {
    auth: 'user',
    can: 'api_config.view',
    summary: 'The last calls of every API connection, newest first; changes=true: only those that changed something or failed',
    query: z.object({ changes: z.enum(['true', 'false']).default('false'), limit: z.coerce.number().int().min(1).max(100).default(50) }).strict(),
  },
  async (c) => ok(c.res, await integrationsService.calls(c.query.changes === 'true', c.query.limit)),
);

integrationsApi.get(
  '/api-sync-logs/:id',
  { auth: 'user', can: 'api_config.view', summary: 'One synchronization: counts, what it changed on each batch (at most 200) and the records skipped or with warnings', params: idParams, notFound: 'Sync log not found' },
  async (c) => ok(c.res, await integrationsService.log(c.params.id)),
);
