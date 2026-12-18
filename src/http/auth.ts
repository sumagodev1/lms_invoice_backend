import type { RequestHandler, Response } from 'express';
import { one, type Db } from '../db/database';
import { passwordVersion, readSession } from '../lib/tokens';
import { effectivePermissions, type Permission } from '../rbac/permissions';
import { AppError } from './errors';

/*
 * The signed-in user, read again on every request so that a change of role or permissions works at once. The Super Admin role
 * may do everything; any other user what their role and their own grants and denials give (rbac/permissions.ts).
 */
export interface User {
  id: string;
  name: string;
  email: string;
  roleId: string;
  roleName: string;
  isSuper: boolean;
  permissions: ReadonlySet<Permission>;
}

export const PASSWORD_CHANGED = 'Your password was changed. Please log in again.';

interface UserRow {
  id: string;
  name: string;
  email: string;
  password_changed_at: Date;
  role_id: string;
  role_name: string;
  is_super: boolean;
  role_active: boolean;
  role_permissions: string[] | null;
  own: { permission: string; allowed: boolean }[] | null;
}

/* An active user with their role and permissions (null = no such user, or switched off). */
export async function loadUser(id: string, db?: Db): Promise<(User & { passwordChangedAt: Date }) | null> {
  const u = await one<UserRow>(
    `SELECT u.id, u.name, u.email, u.password_changed_at,
            r.id AS role_id, r.name AS role_name, r.is_super, (r.is_active AND r.deleted_at IS NULL) AS role_active,
            (SELECT json_agg(p.permission) FROM role_permissions p WHERE p.role_id = r.id) AS role_permissions,
            (SELECT json_agg(json_build_object('permission', o.permission, 'allowed', o.allowed))
               FROM user_permissions o WHERE o.user_id = u.id) AS own
     FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1 AND u.is_active AND u.deleted_at IS NULL`,
    [id],
    db,
  );
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    roleId: u.role_id,
    roleName: u.role_name,
    isSuper: u.is_super && u.role_active,
    permissions: effectivePermissions(
      { isSuper: u.is_super, isActive: u.role_active, permissions: u.role_permissions ?? [] },
      u.own ?? [],
    ),
    passwordChangedAt: u.password_changed_at,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bearer = (header: string | undefined) => {
  const [scheme, value] = (header ?? '').split(' ');
  return scheme?.toLowerCase() === 'bearer' && value ? value : null;
};

/* A signed-in, active user. */
export const requireUser: RequestHandler = (req, res, next) => {
  const token = bearer(req.header('authorization'));
  const session = token ? readSession(token) : null;
  if (!session || !UUID.test(session.id)) return next(AppError.unauthorized());
  loadUser(session.id)
    .then((user) => {
      if (!user) throw AppError.unauthorized();
      if (session.pv !== passwordVersion(user.passwordChangedAt)) throw AppError.unauthorized(PASSWORD_CHANGED);
      const { passwordChangedAt: _changed, ...rest } = user;
      res.locals.user = rest satisfies User;
      next();
    })
    .catch(next);
};

/* A user with at least one of the permissions; else 403. After requireUser. */
export const requirePermission =
  (...any: Permission[]): RequestHandler =>
  (_req, res, next) => {
    const user = res.locals.user as User | undefined;
    if (!user) return next(AppError.unauthorized());
    next(any.some((p) => user.permissions.has(p)) ? undefined : AppError.forbidden());
  };

export const can = (user: User, permission: Permission): boolean => user.permissions.has(permission);
export const userOf = (res: Response) => res.locals.user as User;
