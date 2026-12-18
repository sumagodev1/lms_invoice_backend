import { z } from 'zod';
import { rows, one } from '../../db/database';
import { Api, by } from '../../http/api';
import { userOf } from '../../http/auth';
import { created, ok, pageMeta } from '../../http/respond';
import { flag, hasChange, idParams, isoDate, NO_CHANGE, optionalText, paging, queryFlag, text, uuid } from '../../http/schemas';
import { password } from './auth.routes';
import { rolesService, usersService } from './access.service';

/* User and Role Management (PRD §3), and the audit log (§23). */
export const accessApi = new Api('Access: users, roles, audit');

const permissionList = z.array(z.string().max(80)).max(300);
const email = z.string().trim().toLowerCase().email('Enter a valid email').max(200);

accessApi.get('/roles', { auth: 'user', can: 'users_roles.view', summary: 'Every role with its permissions', returns: 'Role[]' }, async ({ res }) =>
  ok(res, await rolesService.list()),
);

accessApi.post(
  '/roles',
  {
    auth: 'user',
    can: 'users_roles.create',
    summary: 'Creates a role with permissions',
    status: 201,
    body: z
      .object({ name: text('Name', 2, 80), description: optionalText('Description', 500).optional(), permissions: permissionList, is_active: flag('is_active').optional() })
      .strict(),
  },
  async (c) => created(c.res, await rolesService.create(by(c), userOf(c.res), c.body), 'Role created'),
);

accessApi.patch(
  '/roles/:id',
  {
    auth: 'user',
    can: 'users_roles.edit',
    summary: 'Renames a role, changes its permissions, switches it on or off',
    params: idParams,
    notFound: 'Role not found',
    body: z
      .object({ name: text('Name', 2, 80), description: optionalText('Description', 500), permissions: permissionList, is_active: flag('is_active') })
      .partial()
      .strict()
      .refine(hasChange, NO_CHANGE),
  },
  async (c) => ok(c.res, await rolesService.update(by(c), userOf(c.res), c.params.id, c.body), 'Role saved'),
);

accessApi.delete(
  '/roles/:id',
  { auth: 'user', can: 'users_roles.delete', summary: 'Deletes a role no user has', params: idParams, notFound: 'Role not found' },
  async (c) => {
    await rolesService.remove(by(c), userOf(c.res), c.params.id);
    ok(c.res, null, 'Role deleted');
  },
);

accessApi.get(
  '/users',
  {
    auth: 'user',
    can: 'users_roles.view',
    summary: 'Users, paged',
    query: z.object({ ...paging, search: z.string().trim().max(100).optional(), role_id: uuid.optional(), is_active: queryFlag.optional() }).strict(),
  },
  async (c) => {
    const r = await usersService.list(c.query);
    ok(c.res, r.data, undefined, r.meta);
  },
);

accessApi.get('/users/:id', { auth: 'user', can: 'users_roles.view', summary: 'One user', params: idParams, notFound: 'User not found' }, async (c) =>
  ok(c.res, await usersService.get(c.params.id)),
);

accessApi.post(
  '/users',
  {
    auth: 'user',
    can: 'users_roles.create',
    summary: 'Creates a user',
    status: 201,
    body: z.object({ name: text('Name', 2, 120), email, password, role_id: uuid, is_active: flag('is_active').optional() }).strict(),
  },
  async (c) => created(c.res, await usersService.create(by(c), userOf(c.res), c.body), 'User created'),
);

accessApi.patch(
  '/users/:id',
  {
    auth: 'user',
    can: 'users_roles.edit',
    summary: 'Changes a user (name, email, role, status, a new password)',
    params: idParams,
    notFound: 'User not found',
    body: z
      .object({ name: text('Name', 2, 120), email, role_id: uuid, is_active: flag('is_active'), password })
      .partial()
      .strict()
      .refine(hasChange, NO_CHANGE),
  },
  async (c) => ok(c.res, await usersService.update(by(c), userOf(c.res), c.params.id, c.body), 'User saved'),
);

accessApi.put(
  '/users/:id/permissions',
  {
    auth: 'user',
    can: 'users_roles.edit',
    summary: "A user's own grants and denials on top of the role",
    params: idParams,
    notFound: 'User not found',
    body: z.object({ grants: permissionList, denials: permissionList }).strict(),
  },
  async (c) => ok(c.res, await usersService.setPermissions(by(c), userOf(c.res), c.params.id, c.body), 'Permissions saved'),
);

accessApi.delete(
  '/users/:id',
  { auth: 'user', can: 'users_roles.delete', summary: 'Deletes a user (kept in history)', params: idParams, notFound: 'User not found' },
  async (c) => {
    await usersService.remove(by(c), userOf(c.res), c.params.id);
    ok(c.res, null, 'User deleted');
  },
);

accessApi.get(
  '/audit-logs',
  {
    auth: 'user',
    can: 'audit.view',
    summary: 'The audit log, newest first, with filters',
    query: z
      .object({
        ...paging,
        entity: z.string().trim().max(60).optional(),
        record_id: z.string().trim().max(120).optional(),
        user_id: uuid.optional(),
        action: z.string().trim().max(80).optional(),
        from: isoDate('From').optional(),
        to: isoDate('To').optional(),
      })
      .strict(),
  },
  async (c) => {
    const q = c.query;
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (q.entity) add('entity = ?', q.entity);
    if (q.record_id) add('record_id = ?', q.record_id);
    if (q.user_id) add('user_id = ?', q.user_id);
    if (q.action) add('action LIKE ?', `${q.action}%`);
    if (q.from) add("created_at >= (?::date)::timestamptz", q.from);
    if (q.to) add("created_at < (?::date + 1)::timestamptz", q.to);
    const filter = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM audit_logs ${filter}`, params))!.n;
    params.push(q.limit, (q.page - 1) * q.limit);
    const data = await rows(
      `SELECT id, action, entity, record_id, before, after, reason, user_id, user_name, request_id, created_at
       FROM audit_logs ${filter} ORDER BY created_at DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    ok(c.res, data, undefined, pageMeta(q.page, q.limit, total));
  },
);
