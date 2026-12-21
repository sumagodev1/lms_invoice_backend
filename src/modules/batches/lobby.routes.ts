import { z } from 'zod';
import { Api, by } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { idParams, optionalText, paging, text, uuid } from '../../http/schemas';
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
  '/lobby/:id/course',
  {
    auth: 'user',
    can: 'batches.edit',
    summary: 'Says which course the batch is of, for all batches of that course of the other system: an existing one, or a new one (which needs masters.create)',
    params: idParams,
    notFound: 'Batch not found',
    body: z
      .object({
        course_id: uuid.optional(),
        new_course: z.object({ name: text('Course name', 2, 300), category: optionalText('Category', 300).optional() }).strict().optional(),
      })
      .strict()
      .refine((b) => !b.course_id !== !b.new_course, 'Choose a course, or enter a new one'),
  },
  async (c) => {
    if (c.body.new_course && !can(userOf(c.res), 'masters.create')) throw AppError.forbidden();
    const r = await lobbyService.confirmCourse(by(c), c.params.id, c.body);
    ok(c.res, r, `Course confirmed for ${r.batches} batch${r.batches === 1 ? '' : 'es'}.${await followUp(by(c))}`);
  },
);

lobbyApi.post(
  '/lobby/:id/configure',
  {
    auth: 'user',
    can: 'financial_config.configure',
    summary: 'Configures this started batch alone (OPEN_QUESTIONS Q-65): the Annexure and fee of its course, saved before, apply to it, and it starts as soon as nothing else is missing',
    params: idParams,
    notFound: 'Batch not found',
    body: z.object({}).strict(),
  },
  async (c) => {
    const r = await lobbyService.configure(by(c), c.params.id);
    await followUp(by(c));
    const s = await lobbyService.standing(c.params.id);
    const name = r.name ?? 'The batch';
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
