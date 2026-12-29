import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { approvedBatch, createTestContext, NO_REFERENCES, type TestContext } from './helpers/app';

/*
 * Generate invoice checks the invoice before it is issued (OPEN_QUESTIONS Q-66): the references it prints may not be empty, and
 * the student count and the references can be changed with it. All values are made up.
 */
let t: TestContext;
let clientId: string;
const COMPANY = {
  name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A',
  bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch',
};
const CLIENT = { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5' };

beforeAll(async () => {
  t = await createTestContext();
  expect((await t.as('super').put('/company', COMPANY)).status).toBe(200);
  const c = await t.as('super').post('/clients', CLIENT);
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  clientId = c.body.data.id;
  setToday('2027-01-01');
});
afterAll(() => setToday('2026-12-18'));

const firstMilestone = async (batchId: string) => ((await t.as('super').get(`/batches/${batchId}`)).body.data.milestones[0] as { id: string }).id;
const batch = async (id: string) =>
  (await t.db.query<{ client_po_number: string | null; client_po_date: string | null; engagement_order: string | null }>('SELECT client_po_number, client_po_date, engagement_order FROM batches WHERE id = $1', [id])).rows[0]!;
const fields = (body: { error?: { details?: { field: string }[] } }) => (body.error?.details ?? []).map((d) => d.field);

describe('the references of an invoice before it is issued', () => {
  it('are asked for when empty: nothing is issued without them', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { ...NO_REFERENCES, client_id: clientId });
    const m = await firstMilestone(batchId);
    const details = (await t.as('super').get(`/batch-milestones/${m}/details`)).body.data;
    expect(details.references).toEqual({ client_id: clientId, client: { id: clientId, name: 'Test Client' }, engagement_order: null, client_engagement_order: null, client_po_number: null, client_po_date: null, purchase_order: null, suggested_batch_order: null });
    const r = await t.as('user').post(`/batch-milestones/${m}/invoices`, {});
    expect(r.status).toBe(422);
    expect(fields(r.body).sort()).toEqual(['body.client_po_date', 'body.client_po_number', 'body.engagement_order']);
    expect(JSON.stringify(r.body)).toContain('Enter the Batch-wise Order number: it is printed on the invoice');
    expect((await t.db.query('SELECT 1 FROM invoices WHERE milestone_id = $1', [m])).rows).toHaveLength(0);
  });

  it('are taken with Generate invoice, saved on the batch with the invoice, and printed; never without the invoice', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { ...NO_REFERENCES, client_id: clientId });
    const m = await firstMilestone(batchId);
    const given = { client_po_number: 'TEST/PO/7', client_po_date: '2026-12-05', engagement_order: 'TEST/WO/07 dated 01/12/2026' };
    /* Refused for another reason: what was entered is not kept either. */
    expect((await t.as('user').post(`/batch-milestones/${m}/invoices`, { ...given, expected_total: '1.00' })).status).toBe(409);
    expect(await batch(batchId)).toEqual({ client_po_number: null, client_po_date: null, engagement_order: null });
    const r = await t.as('user').post(`/batch-milestones/${m}/invoices`, given);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.content.po).toMatchObject({ number: 'TEST/PO/7', date: '2026-12-05', source: 'CLIENT' });
    expect(r.body.data.content.buyer.engagement_order).toBe('TEST/WO/07 dated 01/12/2026');
    expect(await batch(batchId)).toEqual(given);
    const log = await t.db.query<{ user_name: string; reason: string; after: object }>("SELECT user_name, reason, after FROM audit_logs WHERE action = 'batch.update' AND record_id = $1", [batchId]);
    expect(log.rows).toEqual([{ user_name: 'Test user', reason: 'Entered before the invoice of M1 was generated', after: given }]);
  });

  it('can be changed with the student count, each with a reason, and the amount follows', async () => {
    expect((await t.as('super').put(`/clients/${clientId}`, { ...CLIENT, engagement_order: 'TEST/WO/01 dated 01/12/2026' })).status).toBe(200);
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { ...NO_REFERENCES, client_id: clientId, client_po_number: 'TEST/PO/8', client_po_date: '2026-12-06' });
    const m = await firstMilestone(batchId);
    /* The engagement order of the client counts: only what replaces another, and a new count, need a reason. */
    expect((await t.as('super').get(`/batch-milestones/${m}/details`)).body.data.references).toMatchObject({ engagement_order: null, client_engagement_order: 'TEST/WO/01 dated 01/12/2026', client_po_number: 'TEST/PO/8' });
    const noReason = await t.as('user').post(`/batch-milestones/${m}/invoices`, { client_po_number: 'TEST/PO/9' });
    expect(noReason.status).toBe(422);
    expect(JSON.stringify(noReason.body)).toContain('Give the reason for changing the Batch-wise Order number');
    expect(fields((await t.as('user').post(`/batch-milestones/${m}/invoices`, { quantity: 20 })).body)).toEqual(['body.reason']);
    const preview = (await t.as('user').get(`/batch-milestones/${m}/quantity-preview?quantity=20`)).body.data;
    const r = await t.as('user').post(`/batch-milestones/${m}/invoices`, {
      quantity: 20, client_po_number: 'TEST/PO/9', expected_total: preview.amounts.total, reason: 'Eight left before the start; the order was renumbered',
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.content.line.quantity).toBe(20);
    expect(r.body.data.content.tax.total).toBe(preview.amounts.total);
    expect(r.body.data.content.po.number).toBe('TEST/PO/9');
    expect(r.body.data.content.buyer.engagement_order).toBe('TEST/WO/01 dated 01/12/2026');
    const history = (await t.as('user').get(`/batch-milestones/${m}/quantity-history`)).body.data;
    expect(history).toEqual([expect.objectContaining({ new_quantity: 20, reason: 'Eight left before the start; the order was renumbered', changed_by_name: 'Test user' })]);
  });

  it('come with the client chosen: it is billed, its state decides the GST, and it stays on the batch', async () => {
    const other = (await t.as('super').post('/clients', { ...CLIENT, name: 'Other Client', state: 'Karnataka', state_code: '29', gstin: '29BBBBB1111B1Z5', engagement_order: 'TEST/WO/29 dated 02/12/2026' })).body.data.id as string;
    /* A batch that names no client: the default one is offered, and choosing another needs no reason. */
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { ...NO_REFERENCES, client_po_number: 'TEST/PO/10', client_po_date: '2026-12-06' });
    const m = await firstMilestone(batchId);
    expect((await t.as('user').get(`/batch-milestones/${m}/details`)).body.data).toMatchObject({ references: { client_id: null, client: { id: clientId, name: 'Test Client' } } });
    const count = (await t.as('user').get(`/batch-milestones/${m}/details`)).body.data.quantities.invoice as number;
    const preview = (await t.as('user').get(`/batch-milestones/${m}/quantity-preview?quantity=${count}&client_id=${other}`)).body.data;
    expect(fields((await t.as('user').post(`/batch-milestones/${m}/invoices`, { client_id: batchId })).body)).toEqual(['body.client_id']);
    const r = await t.as('user').post(`/batch-milestones/${m}/invoices`, { client_id: other, expected_total: preview.amounts.total });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.client_name).toBe('Other Client');
    expect(r.body.data.content.buyer.engagement_order).toBe('TEST/WO/29 dated 02/12/2026');
    expect(r.body.data.content.tax).toMatchObject({ supply_type: 'INTER_STATE', cgst: '0.00', total: preview.amounts.total });
    const log = await t.db.query<{ before: object; after: object }>("SELECT before, after FROM audit_logs WHERE action = 'batch.update' AND record_id = $1", [batchId]);
    expect(log.rows).toEqual([{ before: { client_id: null }, after: { client_id: other } }]);

    /* One that replaces the client of the batch needs a reason; one switched off is refused. */
    const second = await approvedBatch(t, 'ANNEXURE_1', { ...NO_REFERENCES, client_id: clientId, client_po_number: 'TEST/PO/11', client_po_date: '2026-12-06' });
    const m2 = await firstMilestone(second.batchId);
    const noReason = await t.as('user').post(`/batch-milestones/${m2}/invoices`, { client_id: other });
    expect(noReason.status).toBe(422);
    expect(JSON.stringify(noReason.body)).toContain('Give the reason for changing the client');
    await t.db.query('UPDATE clients SET is_active = false WHERE id = $1', [other]);
    expect(JSON.stringify((await t.as('user').post(`/batch-milestones/${m2}/invoices`, { client_id: other, reason: 'Billed to the other client' })).body)).toContain('This client is switched off');
    /* Nothing was kept of the refused ones: it is billed to its own client, whose order replaces one typed for the batch without a reason; another order needs one. */
    await t.db.query("UPDATE batches SET engagement_order = 'TYPED/1' WHERE id = $1", [second.batchId]);
    expect(fields((await t.as('user').post(`/batch-milestones/${m2}/invoices`, { engagement_order: 'TYPED/2' })).body)).toEqual(['body.reason']);
    const own = await t.as('user').post(`/batch-milestones/${m2}/invoices`, { engagement_order: 'TEST/WO/01 dated 01/12/2026' });
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(own.body.data.client_name).toBe('Test Client');
    expect(own.body.data.content.buyer.engagement_order).toBe('TEST/WO/01 dated 01/12/2026');
  });
});
