import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { one, pgliteDatabase, rows } from '../src/db/database';
import { migrate } from '../src/db/migrate';
import { resetTestData } from '../src/db/reset';
import { setToday } from '../src/lib/dates';
import { approvedBatch, createTestContext, type TestContext } from './helpers/app';

/* npm run data:reset (src/db/reset.ts) on test data: made-up values, in memory. */
let t: TestContext;
const COMPANY = {
  name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A',
  bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch',
};
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const n = async (table: string, where = 'true') => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, [], t.db))!.n;
const file = (key: string) => existsSync(path.join(env.storageDir, ...key.split('/')));
let companyId: string;
let invoicePdf: string;
let logo: string;

beforeAll(async () => {
  t = await createTestContext();
  const co = await t.as('super').post('/company-profiles', COMPANY);
  companyId = co.body.data.id;
  expect((await t.as('super').post(`/company-profiles/${companyId}/logo`).attach('file', PNG, 'logo.png')).status).toBe(200);
  expect((await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', engagement_order: 'TEST/WO/01 dated 01/12/2026' })).status).toBe(201);
  setToday('2027-01-01');
  const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
  const m = (await t.as('super').get(`/batches/${batchId}`)).body.data.milestones[0] as { id: string };
  const inv = await t.as('super').post(`/batch-milestones/${m.id}/invoices`);
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  expect(inv.body.data.invoice_number).toBe('INV/2026-27/0001');
  expect((await t.as('payment').post(`/invoices/${inv.body.data.id}/payments`, { amount: 1000, payment_date: '2027-01-01', payment_mode: 'NEFT' })).status).toBe(201);
  invoicePdf = (await one<{ storage_key: string }>("SELECT storage_key FROM documents WHERE kind = 'INVOICE_PDF'", [], t.db))!.storage_key;
  logo = (await one<{ storage_key: string }>("SELECT storage_key FROM documents WHERE kind = 'LOGO'", [], t.db))!.storage_key;
});
afterAll(() => setToday('2026-12-18'));

describe('removing the test data', () => {
  it('only counts without apply', async () => {
    const r = await resetTestData(t.db, { masters: false, apply: false });
    expect(r.applied).toBe(false);
    const of = Object.fromEntries(r.removed.map((x) => [x.table, x.rows]));
    expect(of).toMatchObject({ batches: 1, invoices: 1, invoice_payments: 1, documents: 1 });
    expect(of.audit_logs).toBeGreaterThan(0);
    expect(await n('invoices')).toBe(1);
    expect(file(invoicePdf)).toBe(true);
  });

  it('removes batches, invoices, payments, their files, counters and the audit log, and keeps the setup', async () => {
    const users = await n('users');
    const r = await resetTestData(t.db, { masters: false, apply: true });
    expect(r).toMatchObject({ applied: true, files: 1 });
    for (const table of ['batches', 'batch_milestones', 'batch_financial_snapshots', 'invoices', 'invoice_payments', 'invoice_mails', 'notifications', 'number_sequences'])
      expect(await n(table), table).toBe(0);
    expect(file(invoicePdf)).toBe(false);
    /* Kept: users, settings, Annexures, the company with its logo, the client, courses and fees. */
    expect(await n('users')).toBe(users);
    expect(await n('annexure_types')).toBeGreaterThan(0);
    expect(await n('company_profiles')).toBe(1);
    expect(await n('documents', "kind = 'LOGO'")).toBe(1);
    expect(file(logo)).toBe(true);
    expect(await n('clients')).toBe(1);
    expect(await n('courses')).toBe(1);
    expect(await n('course_financial_configs')).toBe(1);
    /* One audit row says what was done. */
    const log = await rows<{ action: string; user_name: string }>('SELECT action, user_name FROM audit_logs', [], t.db);
    expect(log).toEqual([{ action: 'system.reset_test_data', user_name: 'System' }]);
    /* The history guards are back on. */
    await expect(t.db.query("DELETE FROM documents WHERE kind = 'LOGO'")).rejects.toThrow(/history/);
  });

  it('starts the invoice numbers again from 0001', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const m = (await t.as('super').get(`/batches/${batchId}`)).body.data.milestones[0] as { id: string };
    const inv = await t.as('super').post(`/batch-milestones/${m.id}/invoices`);
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.data.invoice_number).toBe('INV/2026-27/0001');
  });

  it('with masters, also removes programs, courses, fees, clients and the company with its logo', async () => {
    const r = await resetTestData(t.db, { masters: true, apply: true });
    expect(r.applied).toBe(true);
    for (const table of ['batches', 'invoices', 'programs', 'courses', 'course_financial_configs', 'clients', 'company_profiles']) expect(await n(table), table).toBe(0);
    expect(await n('documents')).toBe(0);
    expect(file(logo)).toBe(false);
    expect(await n('annexure_types')).toBeGreaterThan(0);
    expect(await n('milestone_config_sets')).toBeGreaterThan(0);
    expect(await n('users')).toBeGreaterThan(0);
    expect((await t.as('super').get('/settings')).status).toBe(200);
  });
});

describe('removing everything but the Super Admin', () => {
  /* What the seeded tables hold, without ids, times and who: to compare with a new installation. */
  const shape = async (db: Parameters<typeof rows>[2]) => ({
    roles: await rows('SELECT name, description, is_super, is_active FROM roles WHERE deleted_at IS NULL ORDER BY name', [], db),
    permissions: await rows('SELECT r.name, p.permission FROM role_permissions p JOIN roles r ON r.id = p.role_id ORDER BY 1, 2', [], db),
    annexures: await rows('SELECT code, name, workflow, rules, invoice_description, auto_invoice, invoice_mail_to, reminder_days, is_active FROM annexure_types ORDER BY code', [], db),
    terms: await rows(
      `SELECT t.code, s.name, s.version, s.effective_from, s.status, i.sequence, i.code AS item, i.percentage, i.date_method, i.date_value
       FROM milestone_config_sets s JOIN annexure_types t ON t.id = s.annexure_type_id JOIN milestone_config_items i ON i.set_id = s.id ORDER BY 1, 3, 6`,
      [],
      db,
    ),
    settings: await rows('SELECT key, value FROM settings ORDER BY key', [], db),
  });

  it('keeps the Super Admin users and makes the rest as on a new installation', async () => {
    /* Test data of every kind: a batch with an invoice, a company, a changed Annexure, setting and role, another user. */
    expect((await t.as('super').post('/company-profiles', COMPANY)).status).toBe(201);
    expect((await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27' })).status).toBe(201);
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const m = (await t.as('super').get(`/batches/${batchId}`)).body.data.milestones[0] as { id: string };
    const inv = await t.as('super').post(`/batch-milestones/${m.id}/invoices`);
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    await t.db.query("UPDATE annexure_types SET auto_invoice = true, invoice_mail_to = '[\"test@example.com\"]' WHERE code = 'ANNEXURE_1'");
    await t.db.query("UPDATE settings SET value = '45' WHERE key = 'payment_terms_days'");
    await t.db.query("DELETE FROM role_permissions WHERE permission = 'reports.view'");
    await t.db.query("INSERT INTO roles (name) VALUES ('Test Role')");
    const supers = await rows<{ id: string; email: string; password_hash: string }>(
      'SELECT u.id, u.email, u.password_hash FROM users u JOIN roles r ON r.id = u.role_id WHERE r.is_super AND u.deleted_at IS NULL ORDER BY u.email',
      [],
      t.db,
    );
    expect(supers.length).toBeGreaterThan(0);
    expect(await n('users')).toBeGreaterThan(supers.length);

    const dry = await resetTestData(t.db, { masters: true, all: true, apply: false });
    expect(dry.applied).toBe(false);
    expect(dry.kept).toEqual(supers.map((u) => u.email));
    expect(await n('invoices')).toBe(1);

    const r = await resetTestData(t.db, { masters: true, all: true, apply: true });
    expect(r.applied).toBe(true);
    /* Only the Super Admin users, as they were, with the Super Admin role. */
    const left = await rows<{ id: string; email: string; password_hash: string; is_super: boolean }>(
      'SELECT u.id, u.email, u.password_hash, r.is_super FROM users u JOIN roles r ON r.id = u.role_id ORDER BY u.email',
      [],
      t.db,
    );
    expect(left).toEqual(supers.map((u) => ({ ...u, is_super: true })));
    expect((await t.as('super').get('/settings')).status).toBe(200);
    /* Nothing else is left. */
    for (const table of ['batches', 'invoices', 'programs', 'courses', 'clients', 'company_profiles', 'documents', 'po_templates', 'api_configurations', 'number_sequences'])
      expect(await n(table), table).toBe(0);
    expect(await rows('SELECT action FROM audit_logs', [], t.db)).toEqual([{ action: 'system.reset_test_data' }]);
    /* Roles, Annexures, payment terms and settings as a new installation has them. */
    const fresh = await pgliteDatabase();
    await migrate(fresh);
    expect(await shape(t.db)).toEqual(await shape(fresh));
    await fresh.close();
    /* The history guards are on, and the system works: a program can be added again. */
    expect((await one<{ n: number }>("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname IN ('invoices_history', 'documents_history') AND tgenabled = 'O'", [], t.db))!.n).toBe(2);
    expect((await t.as('super').post('/programs', { name: 'Program after reset' })).status).toBe(201);
  });

  it('refuses when no active Super Admin user would be left, and changes nothing', async () => {
    await t.db.query('UPDATE users SET is_active = false');
    await expect(resetTestData(t.db, { masters: true, all: true, apply: true })).rejects.toThrow(/No active Super Admin/);
    await t.db.query('UPDATE users SET is_active = true');
    expect(await n('programs')).toBe(1);
  });
});
