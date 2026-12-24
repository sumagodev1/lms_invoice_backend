import { z } from 'zod';
import { Api, record } from '../../http/api';
import { userOf } from '../../http/auth';
import { ok } from '../../http/respond';
import { paging, uuid } from '../../http/schemas';
import { notificationsService } from './notifications.service';

/* What happened by itself and what is coming up, for the signed-in user. */
export const notificationsApi = new Api('Notifications');

notificationsApi.get(
  '/notifications',
  {
    auth: 'user',
    summary: 'The notifications and reminders the signed-in user may see, newest first',
    query: z.object({ ...paging, unread: z.enum(['true', 'false']).optional() }).strict(),
  },
  async (c) => {
    const r = await notificationsService.list(userOf(c.res), { page: c.query.page, limit: c.query.limit, unread: c.query.unread === 'true' });
    ok(c.res, r.data, undefined, r.meta);
  },
);

notificationsApi.get('/notifications/unread', { auth: 'user', summary: 'How many notifications the signed-in user has not read' }, async (c) =>
  ok(c.res, await notificationsService.unread(userOf(c.res))),
);

notificationsApi.post(
  '/notifications/read',
  { auth: 'user', summary: 'Marks notifications as read by the signed-in user: those given, or all', body: z.object({ ids: z.array(uuid).min(1).max(200).optional() }).strict() },
  async (c) => {
    const r = await notificationsService.read(userOf(c.res), c.body.ids);
    await record(c, { action: 'notification.read', entity: 'notification', recordId: c.body.ids?.length === 1 ? c.body.ids[0] : null, after: { marked: r.marked } });
    ok(c.res, r, 'Marked as read');
  },
);
