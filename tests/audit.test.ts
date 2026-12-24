import { beforeAll, describe, expect, it } from 'vitest';
import { rows } from '../src/db/database';
import { anonymous, annexureId, approvedBatch, createTestContext, makeCourse, milestonesOf, TEST_PASSWORD, type TestContext } from './helpers/app';

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
  await t.as('super').put('/company', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune', state: 'Maharashtra', state_code: '27' });
  await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Road, Mumbai', state: 'Maharashtra', state_code: '27' });
});

type Row = { action: string; entity: string; record_id: string | null; after: Record<string, unknown> | null; reason: string | null; user_id: string | null; user_name: string; request_id: string | null };
const last = async (action: string) =>
  (await rows<Row>('SELECT action, entity, record_id, after, reason, user_id, user_name, request_id FROM audit_logs WHERE action = $1 ORDER BY id DESC LIMIT 1', [action], t.db))[0];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const good = async <T = { id: string }>(r: PromiseLike<{ status: number; body: { data: T } }>): Promise<T> => {
  const a = await r;
  expect(a.status, JSON.stringify(a.body)).toBeLessThan(300);
  return a.body.data;
};

describe('activity that changes nothing is logged too', () => {
  it('signing in and out, and a sign-in that failed, without the password', async () => {
    const login = (email: string, password: string) => anonymous(t.app).post('/auth/login', { email, password });
    expect((await login('user@test.local', 'not-the-Passw0rd')).status).toBe(401);
    expect(await last('auth.sign_in_failed')).toMatchObject({ entity: 'user', record_id: t.users.user.id, user_id: null, user_name: 'Not signed in', reason: 'Wrong email or password', after: { email: 'user@test.local' } });
    expect((await login('nobody@test.local', 'not-the-Passw0rd')).status).toBe(401);
    const unknown = await last('auth.sign_in_failed');
    expect(unknown).toMatchObject({ record_id: null, after: { email: 'nobody@test.local' } });
    expect(unknown!.request_id).toBeTruthy();
    expect(JSON.stringify(await rows('SELECT * FROM audit_logs', [], t.db))).not.toContain('not-the-Passw0rd');
    expect((await login('user@test.local', TEST_PASSWORD)).status).toBe(200);
    expect(await last('auth.login')).toMatchObject({ user_id: t.users.user.id });
    expect((await t.as('user').post('/auth/logout')).status).toBe(200);
    expect(await last('auth.logout')).toMatchObject({ user_id: t.users.user.id, record_id: t.users.user.id });
    expect((await anonymous(t.app).post('/auth/logout')).status).toBe(401);
  });

  it('opening and downloading an invoice, also in the log only, not in the history of its changes', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { start_date: '2026-12-01' });
    const inv = await good<{ id: string; invoice_number: string }>(t.as('user').post(`/batch-milestones/${(await milestonesOf(t, batchId))[0]!.id}/invoices`));
    expect((await t.as('user').get(`/invoices/${inv.id}/download?inline=true`)).status).toBe(200);
    expect((await t.as('user').get(`/invoices/${inv.id}/download`)).status).toBe(200);
    for (const action of ['invoice.open', 'invoice.download']) expect(await last(action)).toMatchObject({ entity: 'invoice', record_id: inv.id, after: { invoice_number: inv.invoice_number }, user_id: t.users.user.id });
    const history = await good<{ changes: Row[] }>(t.as('super').get(`/invoices/${inv.id}/history`));
    expect(history.changes.map((c) => c.action)).toEqual(['invoice.generate']);

    const pay = await good(t.as('payment').post(`/invoices/${inv.id}/payments`, { amount: '100.00', payment_date: '2026-12-18', payment_mode: 'NEFT', transaction_reference: 'T1' }));
    const withFile = await good<{ documents: { id: string }[] }>(t.as('payment').post(`/payments/${pay.id}/documents`).attach('file', PNG, 'slip.png'));
    const doc = withFile.documents[0]!.id;
    expect((await t.as('payment').get(`/payment-documents/${doc}/download`)).status).toBe(200);
    expect(await last('document.download')).toMatchObject({ entity: 'payment', record_id: pay.id, after: { file_name: 'slip.png' } });
    await good(t.as('admin').delete(`/payment-documents/${doc}`, { reason: 'Wrong file' }));
    expect(await last('document.remove')).toMatchObject({ entity: 'payment', reason: 'Wrong file' });

    expect((await t.as('management').get('/reports/batch-wise-invoices/export?format=xlsx')).status).toBe(200);
    expect(await last('report.export')).toMatchObject({ entity: 'report', record_id: 'batch-wise-invoices', user_id: t.users.management.id });
  });
});

describe('every other change is logged', () => {
  it('users, roles and the own password', async () => {
    const role = await good(t.as('super').post('/roles', { name: 'Test role', permissions: ['batches.view'] }));
    const user = await good(t.as('super').post('/users', { name: 'Test Person', email: 'person@test.local', password: TEST_PASSWORD, role_id: role.id }));
    await good(t.as('super').patch(`/users/${user.id}`, { name: 'Test Person Two' }));
    expect(await last('user.update')).toMatchObject({ record_id: user.id });
    const session = await good<{ token: string }>(anonymous(t.app).post('/auth/login', { email: 'person@test.local', password: TEST_PASSWORD }));
    await good(t.as(session.token).post('/auth/change-password', { current_password: TEST_PASSWORD, new_password: `${TEST_PASSWORD}2` }));
    expect(await last('auth.password_change')).toMatchObject({ user_id: user.id });
    await good(t.as('super').delete(`/users/${user.id}`));
    await good(t.as('super').delete(`/roles/${role.id}`));
    expect(await last('user.delete')).toMatchObject({ record_id: user.id });
    expect(await last('role.delete')).toMatchObject({ record_id: role.id });
    expect(JSON.stringify(await rows('SELECT * FROM audit_logs', [], t.db))).not.toContain(TEST_PASSWORD);
  });

  it('programs, courses, clients, the logo, drafts and connections', async () => {
    const { programId, courseId } = await makeCourse(t);
    const a1 = await annexureId(t.db, 'ANNEXURE_1');
    await good(t.as('super').patch(`/programs/${programId}`, { name: 'Renamed program' }));
    const fee = await good(t.as('super').post('/financial-configs', { course_id: courseId, annexure_type_id: a1, fee_per_student: '10.00', fee_includes_gst: false, gst_rate: '18', effective_from: '2026-11-13' }));
    await good(t.as('super').delete(`/financial-configs/${fee.id}`));
    const terms = await good(t.as('super').post('/milestone-configs', {
      annexure_type_id: a1, name: 'Draft', effective_from: '2030-01-01',
      items: [{ sequence: 1, code: 'M1', name: 'Start', percentage: '100', eligibility_type: 'COMMENCEMENT', eligibility_condition: 'Started', date_method: 'START_DATE' }],
    }));
    await good(t.as('super').delete(`/milestone-configs/${terms.id}`));
    const client = await good(t.as('super').post('/clients', { name: 'Second Client', billing_address: '3 Test Road, Mumbai', state: 'Maharashtra', state_code: '27' }));
    await good(t.as('super').post(`/clients/${client.id}/make-default`));
    await good(t.as('super').post('/company/logo').attach('file', PNG, 'logo.png'));
    await good(t.as('super').delete('/company/logo'));
    const api = await good(t.as('super').post('/api-configs', { name: 'Test API', base_url: 'https://api.example.test', endpoint: '/batches', field_mapping: {}, is_enabled: false }));
    await good(t.as('super').delete(`/api-configs/${api.id}`));
    const second = await makeCourse(t);
    await good(t.as('super').delete(`/courses/${second.courseId}`));
    await good(t.as('super').delete(`/programs/${second.programId}`));
    for (const action of ['program.update', 'financial_config.delete_draft', 'milestone_config.delete_draft', 'client.make_default', 'company_profile.logo_removed', 'api_config.delete', 'course.delete', 'program.delete'])
      expect(await last(action), action).toMatchObject({ user_id: t.users.super.id });
  });

  it('PO templates and the evidence of a placement', async () => {
    const tpl = await good<{ id: string; versions: { id: string }[] }>(t.as('super').post('/po-templates', { code: 'AUD', name: 'Audited', content: { company_name: 'Test', company_address: '1 Test Road', number_format: 'T/{SEQ:4}' } }));
    const v1 = tpl.versions[0]!.id;
    await good(t.as('super').patch(`/po-templates/${tpl.id}`, { name: 'Audited too' }));
    await good(t.as('super').post(`/po-template-versions/${v1}/logo`).attach('file', PNG, 'logo.png'));
    await good(t.as('super').delete(`/po-template-versions/${v1}/logo`));
    await good(t.as('super').post(`/po-templates/${tpl.id}/versions`));
    const now = await good<{ versions: { id: string }[] }>(t.as('super').get(`/po-templates/${tpl.id}`));
    await good(t.as('super').delete(`/po-template-versions/${now.versions.find((v) => v.id !== v1)!.id}`));
    await good(t.as('super').delete(`/po-templates/${tpl.id}`, { reason: 'Test' }));
    for (const action of ['po_template.update', 'po_template.logo_removed', 'po_template.delete_version', 'po_template.delete']) expect(await last(action), action).toBeTruthy();

    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const v = await good(t.as('admin').post(`/batches/${batchId}/verifications`, { event_date: '2026-12-18', placement: { successful_candidates: 20, employed: 15, self_employed: 0 } }));
    const doc = (await good<{ documents: { id: string }[] }>(t.as('admin').post(`/verifications/${v.id}/documents`).field('kind', 'PLACEMENT_EVIDENCE').attach('file', PNG, 'evidence.png'))).documents[0]!.id;
    expect((await t.as('admin').get(`/verification-documents/${doc}/download`)).status).toBe(200);
    expect(await last('document.download')).toMatchObject({ entity: 'verification', record_id: v.id, after: { file_name: 'evidence.png' } });
    await good(t.as('admin').delete(`/verification-documents/${doc}`, { reason: 'Wrong file' }));
    expect(await last('document.remove')).toMatchObject({ entity: 'verification' });
  });
});
