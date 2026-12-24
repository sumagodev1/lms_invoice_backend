import { beforeAll, describe, expect, it } from 'vitest';
import { apiMarkdown } from './helpers/api-markdown';
import { anonymous, createTestContext, TEST_PASSWORD, type TestContext } from './helpers/app';

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});

describe('sign-in', () => {
  it('signs in and answers in the standard shape', async () => {
    const r = await anonymous(t.app).post('/auth/login', { email: 'ADMIN@test.local', password: TEST_PASSWORD });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, status: 200, message: 'Signed in' });
    expect(r.body.data.user.role.name).toBe('Invoicing Admin');
    expect(r.body.data.user.permissions).toContain('batches.approve');
    const me = await t.as(r.body.data.token).get('/auth/me');
    expect(me.body.data.email).toBe('admin@test.local');
  });

  it('a wrong password and an unknown email get the same answer', async () => {
    const a = await anonymous(t.app).post('/auth/login', { email: 'admin@test.local', password: 'wrong-password-1' });
    const b = await anonymous(t.app).post('/auth/login', { email: 'nobody@test.local', password: 'wrong-password-1' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.message).toBe(b.body.message);
    expect(a.body.error.code).toBe('UNAUTHORIZED');
  });

  it('no token or a forged token is refused', async () => {
    expect((await anonymous(t.app).get('/batches')).status).toBe(401);
    expect((await t.as('not-a-token').get('/batches')).status).toBe(401);
  });
});

describe('permissions are checked by the server', () => {
  it('management can view but not change', async () => {
    expect((await t.as('management').get('/batches')).status).toBe(200);
    const r = await t.as('management').post('/programs', { name: 'Not allowed' });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe('FORBIDDEN');
  });

  it('the payment user cannot configure milestones or the API', async () => {
    expect((await t.as('payment').post('/milestone-configs', {})).status).toBe(403);
    expect((await t.as('payment').get('/api-configs')).status).toBe(403);
  });

  it('a user has the permissions of the role, and nothing of their own', async () => {
    expect((await t.as('admin').get('/batches')).status).toBe(200);
    /* Granted or denied to one user before there were only roles (OPEN_QUESTIONS Q-68): the rows stay and mean nothing. */
    const own = (permission: string, allowed: boolean) => t.db.query('INSERT INTO user_permissions (user_id, permission, allowed) VALUES ($1, $2, $3)', [t.users.admin.id, permission, allowed]);
    await own('batches.view', false);
    await own('roles.edit', true);
    expect((await t.as('admin').get('/batches')).status).toBe(200);
    const me = (await t.as('admin').get('/auth/me')).body.data;
    expect(me.permissions).toContain('batches.view');
    expect(me.permissions).not.toContain('roles.edit');
    expect((await t.as('super').put(`/users/${t.users.admin.id}/permissions`, { grants: [], denials: [] })).status).toBe(404);
  });

  it('a role that still has a permission that no longer exists can be opened and saved', async () => {
    const role = (await t.as('super').post('/roles', { name: 'Older role', permissions: ['audit.view'] })).body.data;
    await t.db.query("INSERT INTO role_permissions (role_id, permission) VALUES ($1, 'audit.export')", [role.id]);
    const open = ((await t.as('super').get('/roles')).body.data as { id: string; permissions: string[] }[]).find((r) => r.id === role.id)!;
    expect(open.permissions).toEqual(['audit.view']);
    expect((await t.as('super').patch(`/roles/${role.id}`, { permissions: open.permissions })).status).toBe(200);
  });

  it('nobody can delete or change audit rows', async () => {
    await expect(t.db.query('DELETE FROM audit_logs')).rejects.toThrow(/history/);
    await expect(t.db.query("UPDATE audit_logs SET action = 'x'")).rejects.toThrow(/history/);
  });

  it('every change leaves an audit row with the user', async () => {
    const r = await t.as('super').post('/programs', { name: 'Audited program' });
    const a = await t.db.query<{ action: string; user_name: string }>("SELECT action, user_name FROM audit_logs WHERE record_id = $1", [r.body.data.id]);
    expect(a.rows).toEqual([{ action: 'program.create', user_name: 'Test super' }]);
  });
});

describe('validation', () => {
  it('lists every problem at once (422)', async () => {
    const r = await t.as('super').post('/batches', { name: '', batch_quantity: -1 });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('VALIDATION_ERROR');
    const fields = r.body.error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['body.program_id', 'body.course_id', 'body.name', 'body.batch_quantity', 'body.start_date']));
  });

  it('a malformed id is a record that does not exist (404)', async () => {
    expect((await t.as('super').get('/batches/not-a-uuid')).status).toBe(404);
  });

  it('a duplicate master is refused (409)', async () => {
    await t.as('super').post('/programs', { name: 'Twin program' });
    const r = await t.as('super').post('/programs', { name: 'twin PROGRAM' });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('DUPLICATE');
  });
});

describe('API documentation', () => {
  it('documents every endpoint with its permission', async () => {
    const r = await anonymous(t.app).get('/docs.json');
    expect(r.status).toBe(200);
    expect(r.body.paths['/api/v1/batches/{id}/approve'].post.description).toBe('Permission: batches.approve.');
  });

  it('docs/API.md is up to date (npm run docs:api)', async () => {
    await expect(apiMarkdown()).toMatchFileSnapshot('../docs/API.md');
  });
});
