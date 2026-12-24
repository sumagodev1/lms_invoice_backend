import { z } from 'zod';
import { database, one, transaction } from '../../db/database';
import { Api, by, record } from '../../http/api';
import { loadUser, userOf, type User } from '../../http/auth';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { audit } from '../../lib/audit';
import { DUMMY_HASH, checkPassword, hashPassword } from '../../lib/secrets';
import { issueSession } from '../../lib/tokens';
import { PERMISSION_MODULES } from '../../rbac/permissions';

/* Sign-in, the signed-in user, own password, and the permission catalogue. */
export const authApi = new Api('Access: sign-in');

export const password = z
  .string({ required_error: 'Password is required' })
  .min(10, 'Password must be at least 10 characters')
  .max(128, 'Password must be at most 128 characters')
  .refine((v) => /[A-Za-z]/.test(v) && /\d/.test(v), 'Password must contain letters and digits');

export const profile = (u: User) => ({
  id: u.id,
  name: u.name,
  email: u.email,
  role: { id: u.roleId, name: u.roleName, is_super: u.isSuper },
  permissions: [...u.permissions].sort(),
});

const WRONG = 'The email or password is incorrect.';

authApi.post(
  '/auth/login',
  {
    auth: 'public',
    limited: true,
    summary: 'Signs in with email and password',
    returns: '{ token, expires_at, user }',
    body: z.object({ email: z.string().trim().toLowerCase().email('Enter a valid email'), password: z.string().min(1).max(128) }).strict(),
  },
  async ({ res, body }) => {
    const row = await one<{ id: string; password_hash: string; is_active: boolean }>(
      'SELECT id, password_hash, is_active FROM users WHERE lower(email) = $1 AND deleted_at IS NULL',
      [body.email],
    );
    const good = await checkPassword(body.password, row?.password_hash ?? DUMMY_HASH);
    const refuse = async (reason: string, answer: string) => {
      await audit(database(), null, {
        action: 'auth.sign_in_failed', entity: 'user', recordId: row?.id, after: { email: body.email }, reason, name: 'Not signed in', requestId: res.locals.requestId as string,
      });
      return AppError.unauthorized(answer);
    };
    if (!row || !good) throw await refuse('Wrong email or password', WRONG);
    const user = row.is_active ? await loadUser(row.id) : null;
    if (!user) throw await refuse('The account is switched off', 'This account is switched off. Ask the Super Admin.');
    await transaction(async (tx) => {
      await tx.query('UPDATE users SET last_login_at = now() WHERE id = $1', [user.id]);
      await audit(tx, { id: user.id, name: user.name, requestId: res.locals.requestId as string }, {
        action: 'auth.login',
        entity: 'user',
        recordId: user.id,
      });
    });
    const session = issueSession(user.id, user.passwordChangedAt);
    const { passwordChangedAt: _c, ...rest } = user;
    ok(res, { token: session.token, expires_at: session.expiresAt, user: profile(rest) }, 'Signed in');
  },
);

authApi.post('/auth/logout', { auth: 'user', summary: 'Records that the user signed out; the panel then forgets the token' }, async (c) => {
  await record(c, { action: 'auth.logout', entity: 'user', recordId: userOf(c.res).id });
  ok(c.res, null, 'Signed out');
});

authApi.get('/auth/me', { auth: 'user', summary: 'The signed-in user, role and permissions', returns: 'Profile' }, ({ res }) =>
  ok(res, profile(userOf(res))),
);

authApi.post(
  '/auth/change-password',
  {
    auth: 'user',
    limited: true,
    summary: 'Changes the own password; other sessions end',
    returns: '{ token, expires_at }',
    body: z.object({ current_password: z.string().min(1).max(128), new_password: password }).strict(),
  },
  async (c) => {
    const me = userOf(c.res);
    const row = await one<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [me.id]);
    if (!row || !(await checkPassword(c.body.current_password, row.password_hash)))
      throw AppError.validation([{ field: 'body.current_password', message: 'The current password is incorrect' }]);
    const hash = await hashPassword(c.body.new_password);
    const changed = await transaction(async (tx) => {
      const r = await tx.query<{ password_changed_at: Date }>(
        'UPDATE users SET password_hash = $2, password_changed_at = now(), updated_at = now(), updated_by = $1 WHERE id = $1 RETURNING password_changed_at',
        [me.id, hash],
      );
      await audit(tx, by(c), { action: 'auth.password_change', entity: 'user', recordId: me.id });
      return r.rows[0]!.password_changed_at;
    });
    const session = issueSession(me.id, changed);
    ok(c.res, { token: session.token, expires_at: session.expiresAt }, 'Password changed');
  },
);

authApi.get(
  '/permissions',
  { auth: 'user', summary: 'The catalogue of permissions by module (for the role editor)', returns: 'PermissionModule[]' },
  ({ res }) => ok(res, PERMISSION_MODULES),
);
