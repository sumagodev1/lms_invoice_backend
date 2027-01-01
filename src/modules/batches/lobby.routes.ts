import { z } from 'zod';
import { Api, by } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { idParams, paging, uuid } from '../../http/schemas';
import { oneBatchFee } from './batches.routes';
import { lobbyService } from './lobby.service';
import { followUp } from './start';

/* The started batches: those that wait for something before their invoicing starts, and those already configured. */
export const lobbyApi = new Api('Lobby');

lobbyApi.get(
  '/lobby',
  {
    auth: 'user',
    can: 'batches.view',
    summary: 'The started batches: first those waiting for their configuration, with what each still needs, then those of the other system whose invoicing is already configured, with what it follows',
    query: z
      .object({ ...paging, state: z.enum(['WAITING', 'CONFIGURED']).optional(), search: z.string().trim().max(100).optional(), centre_id: uuid.optional() })
      .strict(),
  },
  async (c) => {
    const r = await lobbyService.list(c.query);
    ok(c.res, r.data, undefined, r.meta);
  },
);

lobbyApi.get('/lobby/count', { auth: 'user', can: 'batches.view', summary: 'How many started batches wait for their configuration, and how many have it' }, async (c) =>
  ok(c.res, await lobbyService.count()),
);

lobbyApi.post(
  '/lobby/:id/configure',
  {
    auth: 'user',
    can: 'financial_config.configure',
    summary: 'Configures this started batch alone (OPEN_QUESTIONS Q-65): to its Annexure, the row of its table it follows (without one, the terms of the whole Annexure) and its fee (with the payment terms chosen, else those that usually apply). A fee other than that of its course under that Annexure is of this batch alone, and needs financial_config.activate; without a fee it takes the one of its course. It starts as soon as nothing else is missing. An approved batch that has not started gets only its row here',
    params: idParams,
    notFound: 'Batch not found',
    body: z
      .object({ annexure_type_id: uuid.optional(), annexure_row_id: uuid.nullable().optional(), fee: oneBatchFee.extend({ pricing_method: z.enum(['PER_CANDIDATE', 'PER_MONTH', 'PER_DAY']).default('PER_CANDIDATE'), milestone_config_set_id: uuid.nullable().default(null) }).optional() })
      .strict()
      .refine((b) => !(b.fee || b.annexure_row_id) || b.annexure_type_id, { path: ['annexure_type_id'], message: 'Choose the Annexure' }),
  },
  async (c) => {
    if (c.body.fee && !can(userOf(c.res), 'financial_config.activate')) throw AppError.forbidden();
    const r = await lobbyService.configure(by(c), c.params.id, c.body);
    await followUp(by(c));
    const s = await lobbyService.standing(c.params.id);
    const name = r.name;
    ok(
      c.res,
      s,
      s.started
        ? `${name} is configured and has started its milestones.`
        : s.needs.length
          ? `${name} is configured. It still waits: ${s.needs.map((n) => n.text).join('; ')}.`
          : `${name} is configured. It waits for its approval.`,
    );
  },
);
