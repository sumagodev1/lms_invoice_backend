import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { env } from '../src/config/env';
import { one, rows } from '../src/db/database';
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
