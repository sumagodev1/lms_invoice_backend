import { one, rows, transaction, type Db } from '../../db/database';
import type { By } from '../../http/api';
import type { User } from '../../http/auth';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { pageMeta } from '../../http/respond';
import { audit, changes } from '../../lib/audit';
import { hashPassword } from '../../lib/secrets';
import { isPermission, type Permission } from '../../rbac/permissions';

/*
 * Users and roles (PRD §3). Rules that keep the access safe:
 * - nobody changes their own role, permissions or status, or deletes themselves;
 * - only a Super Admin gives the Super Admin role, or changes a Super Admin user or the Super Admin role;
 * - a user who is not Super Admin can only grant permissions they hold themselves (no widening of access);
 * - the last active Super Admin always remains.
 * Every change is in the audit log with the values before and after (§3.6 role and permission modification history).
 */
interface RoleRow {
  id: string;
  name: string;
  description: string | null;
  is_super: boolean;
  is_active: boolean;
  permissions: string[];
  users: number;
  created_at: Date;
  updated_at: Date;
}

const ROLE_SELECT = `SELECT r.id, r.name, r.description, r.is_super, r.is_active,
    coalesce((SELECT json_agg(p.permission ORDER BY p.permission) FROM role_permissions p WHERE p.role_id = r.id), '[]') AS permissions,
    (SELECT count(*) FROM users u WHERE u.role_id = r.id AND u.deleted_at IS NULL)::int AS users,
    r.created_at, r.updated_at
  FROM roles r WHERE r.deleted_at IS NULL`;

async function getRole(id: string, db?: Db): Promise<RoleRow> {
  const r = await one<RoleRow>(`${ROLE_SELECT} AND r.id = $1`, [id], db);
  if (!r) throw AppError.notFound('Role not found');
  return r;
}

const assertGrantable = (actor: User, perms: string[]) => {
  const unknown = perms.filter((p) => !isPermission(p));
  if (unknown.length) throw AppError.validation([{ field: 'body.permissions', message: `Unknown permission: ${unknown.join(', ')}` }]);
  if (actor.isSuper) return;
  const beyond = perms.filter((p) => !actor.permissions.has(p as Permission));
  if (beyond.length) throw AppError.forbidden(`You cannot grant permissions you do not have: ${beyond.join(', ')}`);
};

async function activeSupers(db: Db, exceptUser?: string): Promise<number> {
  const r = await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM users u JOIN roles r ON r.id = u.role_id
     WHERE r.is_super AND r.is_active AND r.deleted_at IS NULL AND u.is_active AND u.deleted_at IS NULL AND u.id <> coalesce($1, '00000000-0000-0000-0000-000000000000'::uuid)`,
    [exceptUser ?? null],
    db,
  );
  return r!.n;
}

const uniqueRole = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    if (violated(err) === 'uq_roles_name') throw AppError.duplicate('A role with this name already exists');
    throw err;
  });

export const rolesService = {
  list: () => rows<RoleRow>(`${ROLE_SELECT} ORDER BY r.is_super DESC, lower(r.name)`),
  get: (id: string) => getRole(id),

  create(who: By, actor: User, body: { name: string; description?: string | null; permissions: string[]; is_active?: boolean }) {
    assertGrantable(actor, body.permissions);
    return uniqueRole(() =>
      transaction(async (tx) => {
        const r = await tx.query<{ id: string }>(
          'INSERT INTO roles (name, description, is_active, created_by, updated_by) VALUES ($1, $2, $3, $4, $4) RETURNING id',
          [body.name, body.description ?? null, body.is_active ?? true, who.id],
        );
        const id = r.rows[0]!.id;
        for (const p of new Set(body.permissions)) await tx.query('INSERT INTO role_permissions (role_id, permission) VALUES ($1, $2)', [id, p]);
        const role = await getRole(id, tx);
        await audit(tx, who, { action: 'role.create', entity: 'role', recordId: id, after: role });
        return role;
      }),
    );
  },

  update(who: By, actor: User, id: string, body: { name?: string; description?: string | null; permissions?: string[]; is_active?: boolean }) {
    return uniqueRole(() =>
      transaction(async (tx) => {
        await tx.query('SELECT id FROM roles WHERE id = $1 FOR UPDATE', [id]);
        const before = await getRole(id, tx);
        if (before.is_super && !actor.isSuper) throw AppError.forbidden('Only a Super Admin can change the Super Admin role.');
        if (actor.roleId === id && (body.permissions !== undefined || body.is_active !== undefined))
          throw AppError.forbidden('You cannot change the permissions or status of your own role.');
        if (before.is_super && body.is_active === false) throw AppError.state('The Super Admin role cannot be switched off.');
        if (before.is_super && body.permissions !== undefined)
          throw AppError.state('The Super Admin role has every permission; its permissions cannot be chosen.');
        if (body.permissions) {
          assertGrantable(actor, body.permissions);
          /* A non-super actor also cannot take away permissions they could not have granted. */
          if (!actor.isSuper) assertGrantable(actor, before.permissions.filter((p) => !body.permissions!.includes(p)));
        }
        await tx.query(
          'UPDATE roles SET name = $2, description = $3, is_active = $4, updated_at = now(), updated_by = $5 WHERE id = $1',
          [id, body.name ?? before.name, body.description === undefined ? before.description : body.description, body.is_active ?? before.is_active, who.id],
        );
        if (body.permissions) {
          await tx.query('DELETE FROM role_permissions WHERE role_id = $1', [id]);
          for (const p of new Set(body.permissions)) await tx.query('INSERT INTO role_permissions (role_id, permission) VALUES ($1, $2)', [id, p]);
        }
        const after = await getRole(id, tx);
        const diff = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
        await audit(tx, who, { action: 'role.update', entity: 'role', recordId: id, before: diff.before, after: diff.after });
        return after;
      }),
    );
  },

  remove(who: By, actor: User, id: string) {
    return transaction(async (tx) => {
      await tx.query('SELECT id FROM roles WHERE id = $1 FOR UPDATE', [id]);
      const role = await getRole(id, tx);
      if (role.is_super) throw AppError.state('The Super Admin role cannot be deleted.');
      if (actor.roleId === id) throw AppError.forbidden('You cannot delete your own role.');
      if (role.users > 0) throw AppError.state(`This role is given to ${role.users} user(s). Give them another role first.`);
      await tx.query('UPDATE roles SET deleted_at = now(), is_active = false, updated_by = $2, updated_at = now() WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'role.delete', entity: 'role', recordId: id, before: role });
    });
  },
};

interface UserRow {
  id: string;
  name: string;
  email: string;
  role_id: string;
  role_name: string;
  role_is_super: boolean;
  is_active: boolean;
  last_login_at: Date | null;
  grants: string[];
  denials: string[];
  created_at: Date;
  updated_at: Date;
}

const USER_SELECT = `SELECT u.id, u.name, u.email, u.role_id, r.name AS role_name, r.is_super AS role_is_super, u.is_active,
    u.last_login_at,
    coalesce((SELECT json_agg(o.permission ORDER BY o.permission) FROM user_permissions o WHERE o.user_id = u.id AND o.allowed), '[]') AS grants,
    coalesce((SELECT json_agg(o.permission ORDER BY o.permission) FROM user_permissions o WHERE o.user_id = u.id AND NOT o.allowed), '[]') AS denials,
    u.created_at, u.updated_at
  FROM users u JOIN roles r ON r.id = u.role_id WHERE u.deleted_at IS NULL`;

async function getUser(id: string, db?: Db): Promise<UserRow> {
  const u = await one<UserRow>(`${USER_SELECT} AND u.id = $1`, [id], db);
  if (!u) throw AppError.notFound('User not found');
  return u;
}

async function assertRoleUsable(db: Db, actor: User, roleId: string): Promise<{ is_super: boolean }> {
  const r = await one<{ is_super: boolean; is_active: boolean }>(
    'SELECT is_super, is_active FROM roles WHERE id = $1 AND deleted_at IS NULL',
    [roleId],
    db,
  );
  if (!r) throw AppError.validation([{ field: 'body.role_id', message: 'Choose an existing role' }]);
  if (!r.is_active) throw AppError.validation([{ field: 'body.role_id', message: 'This role is switched off' }]);
  if (r.is_super && !actor.isSuper) throw AppError.forbidden('Only a Super Admin can give the Super Admin role.');
  return r;
}

const uniqueEmail = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    if (violated(err) === 'uq_users_email') throw AppError.duplicate('A user with this email already exists');
    throw err;
  });

export const usersService = {
  async list(q: { page: number; limit: number; search?: string; role_id?: string; is_active?: boolean }) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (q.search) {
      params.push(`%${q.search.toLowerCase()}%`);
      where.push(`(lower(u.name) LIKE $${params.length} OR lower(u.email) LIKE $${params.length})`);
    }
    if (q.role_id) {
      params.push(q.role_id);
      where.push(`u.role_id = $${params.length}`);
    }
    if (q.is_active !== undefined) {
      params.push(q.is_active);
      where.push(`u.is_active = $${params.length}`);
    }
    const filter = where.length ? ` AND ${where.join(' AND ')}` : '';
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n FROM users u WHERE u.deleted_at IS NULL${filter}`, params))!.n;
    params.push(q.limit, (q.page - 1) * q.limit);
    const data = await rows<UserRow>(
      `${USER_SELECT}${filter} ORDER BY lower(u.name), u.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { data, meta: pageMeta(q.page, q.limit, total) };
  },

  get: (id: string) => getUser(id),

  async create(who: By, actor: User, body: { name: string; email: string; password: string; role_id: string; is_active?: boolean }) {
    const hash = await hashPassword(body.password);
    return uniqueEmail(() =>
      transaction(async (tx) => {
        await assertRoleUsable(tx, actor, body.role_id);
        const r = await tx.query<{ id: string }>(
          `INSERT INTO users (name, email, password_hash, role_id, is_active, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
          [body.name, body.email, hash, body.role_id, body.is_active ?? true, who.id],
        );
        const user = await getUser(r.rows[0]!.id, tx);
        await audit(tx, who, { action: 'user.create', entity: 'user', recordId: user.id, after: user });
        return user;
      }),
    );
  },

  async update(
    who: By,
    actor: User,
    id: string,
    body: { name?: string; email?: string; role_id?: string; is_active?: boolean; password?: string },
  ) {
    const hash = body.password ? await hashPassword(body.password) : null;
    return uniqueEmail(() =>
      transaction(async (tx) => {
        await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [id]);
        const before = await getUser(id, tx);
        if (before.role_is_super && !actor.isSuper) throw AppError.forbidden('Only a Super Admin can change a Super Admin user.');
        if (id === actor.id && (body.role_id !== undefined || body.is_active !== undefined))
          throw AppError.forbidden('You cannot change your own role or status.');
        if (body.role_id && body.role_id !== before.role_id) await assertRoleUsable(tx, actor, body.role_id);
        const losesSuper =
          before.role_is_super &&
          before.is_active &&
          (body.is_active === false ||
            (body.role_id !== undefined &&
              body.role_id !== before.role_id &&
              !(await one<{ s: boolean }>('SELECT is_super AS s FROM roles WHERE id = $1', [body.role_id], tx))?.s));
        if (losesSuper && (await activeSupers(tx, id)) === 0) throw AppError.state('The last active Super Admin must remain.');
        await tx.query(
          `UPDATE users SET name = $2, email = $3, role_id = $4, is_active = $5,
             password_hash = coalesce($6, password_hash),
             password_changed_at = CASE WHEN $6::text IS NULL THEN password_changed_at ELSE now() END,
             updated_at = now(), updated_by = $7
           WHERE id = $1`,
          [id, body.name ?? before.name, body.email ?? before.email, body.role_id ?? before.role_id, body.is_active ?? before.is_active, hash, who.id],
        );
        const after = await getUser(id, tx);
        const diff = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
        await audit(tx, who, {
          action: 'user.update',
          entity: 'user',
          recordId: id,
          before: diff.before,
          after: { ...diff.after, ...(hash ? { password: 'changed' } : {}) },
        });
        return after;
      }),
    );
  },

  setPermissions(who: By, actor: User, id: string, body: { grants: string[]; denials: string[] }) {
    return transaction(async (tx) => {
      await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [id]);
      const before = await getUser(id, tx);
      if (id === actor.id) throw AppError.forbidden('You cannot change your own permissions.');
      if (before.role_is_super && !actor.isSuper) throw AppError.forbidden('Only a Super Admin can change a Super Admin user.');
      const both = body.grants.filter((p) => body.denials.includes(p));
      if (both.length) throw AppError.validation([{ field: 'body', message: `Both granted and denied: ${both.join(', ')}` }]);
      assertGrantable(actor, [...body.grants, ...body.denials]);
      await tx.query('DELETE FROM user_permissions WHERE user_id = $1', [id]);
      for (const p of new Set(body.grants)) await tx.query('INSERT INTO user_permissions (user_id, permission, allowed) VALUES ($1, $2, true)', [id, p]);
      for (const p of new Set(body.denials)) await tx.query('INSERT INTO user_permissions (user_id, permission, allowed) VALUES ($1, $2, false)', [id, p]);
      const after = await getUser(id, tx);
      await audit(tx, who, {
        action: 'user.permissions',
        entity: 'user',
        recordId: id,
        before: { grants: before.grants, denials: before.denials },
        after: { grants: after.grants, denials: after.denials },
      });
      return after;
    });
  },

  remove(who: By, actor: User, id: string) {
    return transaction(async (tx) => {
      await tx.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [id]);
      const user = await getUser(id, tx);
      if (id === actor.id) throw AppError.forbidden('You cannot delete your own account.');
      if (user.role_is_super && !actor.isSuper) throw AppError.forbidden('Only a Super Admin can delete a Super Admin user.');
      if (user.role_is_super && user.is_active && (await activeSupers(tx, id)) === 0)
        throw AppError.state('The last active Super Admin must remain.');
      await tx.query('UPDATE users SET deleted_at = now(), is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'user.delete', entity: 'user', recordId: id, before: user });
    });
  },
};
