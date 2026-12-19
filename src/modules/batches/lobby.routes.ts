import { z } from 'zod';
import { Api, by } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { idParams, optionalText, text, uuid } from '../../http/schemas';
import { lobbyService } from './lobby.service';
import { followUp } from './start';

/* Batches that have arrived or are approved, and wait for something before their invoicing starts. */
export const lobbyApi = new Api('Lobby');

lobbyApi.get(
  '/lobby',
  { auth: 'user', can: 'batches.view', summary: 'The batches waiting for their configuration, with what each still needs' },
  async (c) => ok(c.res, await lobbyService.list()),
);

lobbyApi.get('/lobby/count', { auth: 'user', can: 'batches.view', summary: 'How many batches wait in the lobby' }, async (c) =>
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
