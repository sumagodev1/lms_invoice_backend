import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pgliteDatabase } from '../src/db/database';
import { setToday } from '../src/lib/dates';
import { approvedBatch, createTestContext, makeBatch, milestonesOf, needVerifications, type TestContext } from './helpers/app';

/*
 * The centre of a batch entered here: its list, the batch form, and the same filter on every list, dashboard and total. Centres
 * that come from the other system are in started-batches.test.ts. All values are made up.
 */
let t: TestContext;
let pune: { id: string };
let nagpur: { id: string };
let A: { batchId: string; programId: string; courseId: string };
let B: { batchId: string };

const data = async (url: string, who: 'super' | 'user' | 'payment' | 'management' = 'super') => {
  const r = await t.as(who).get(url);
  if (r.status !== 200) throw new Error(`${url}: ${JSON.stringify(r.body)}`);
  return r.body.data;
};

beforeAll(async () => {
  t = await createTestContext();
  await needVerifications(t);
  await t.as('super').post('/company-profiles', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune', state: 'Maharashtra', state_code: '27' });
  await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai', state: 'Maharashtra', state_code: '27' });
  pune = (await t.as('super').post('/centres', { name: 'Pune East', code: 'PE', district_name: 'Pune' })).body.data;
  nagpur = (await t.as('super').post('/centres', { name: 'Nagpur', code: 'NG', district_name: 'Nagpur' })).body.data;
});
afterAll(() => setToday('2026-12-18'));

describe('the list of centres', () => {
  it('is changed by those who may change masters, and seen by everybody who filters by it', async () => {
    expect((await t.as('user').post('/centres', { name: 'No' })).status).toBe(403);
    expect((await t.as('management').patch(`/centres/${pune.id}`, { name: 'No' })).status).toBe(403);
    for (const who of ['user', 'payment', 'management'] as const) expect((await data('/centres', who)).map((c: { name: string }) => c.name), who).toEqual(['Nagpur', 'Pune East']);
  });

  it('has each centre once, and keeps one in use', async () => {
    expect((await t.as('super').post('/centres', { name: 'Other', code: 'pe' })).status).toBe(409);
    const one = (await t.as('super').post('/centres', { name: 'Satara' })).body.data;
    expect((await t.as('super').post('/centres', { name: 'SATARA' })).status).toBe(409);
    expect((await t.as('super').patch(`/centres/${one.id}`, { name: 'Satara City', district_name: 'Satara' })).body.data).toMatchObject({ name: 'Satara City', district_name: 'Satara', source: 'MANUAL' });
    expect((await t.as('super').delete(`/centres/${one.id}`)).status).toBe(200);
    expect(await data('/centres?search=satara')).toEqual([]);
    expect((await data('/audit-logs?entity=centre')).length).toBeGreaterThanOrEqual(5);
  });
});

describe('a batch entered by hand', () => {
  it('can have a centre, also after its approval, with a reason', async () => {
    setToday('2027-01-02');
    A = await approvedBatch(t, 'ANNEXURE_1', { centre_id: pune.id });
    B = await approvedBatch(t, 'ANNEXURE_1', { centre_id: nagpur.id });
    expect(await data(`/batches/${A.batchId}`)).toMatchObject({ centre_name: 'Pune East', centre_code: 'PE', district_name: 'Pune', centre_from: null, end_from: null });
    expect((await t.as('super').patch(`/batches/${A.batchId}`, { centre_id: nagpur.id })).status).toBe(422);
    expect((await t.as('super').patch(`/batches/${A.batchId}`, { centre_id: null, reason: 'Not known' })).body.data.centre_name).toBeNull();
    expect((await t.as('super').patch(`/batches/${A.batchId}`, { centre_id: pune.id, reason: 'Known again' })).body.data.centre_name).toBe('Pune East');
    expect(JSON.stringify(await data(`/batches/${A.batchId}/history`))).toContain('Pune East');
  });

  it('takes only a centre that exists and is switched on; one that is switched off stays where it is', async () => {
    const off = (await t.as('super').post('/centres', { name: 'Closed', is_active: false })).body.data;
    for (const centre_id of [off.id, A.batchId]) await expect(makeBatch(t, A, 'ANNEXURE_1', { centre_id })).rejects.toThrow(/centre/);
    await t.as('super').patch(`/centres/${nagpur.id}`, { is_active: false });
    expect((await t.as('super').patch(`/batches/${B.batchId}`, { remarks: 'Still here', reason: 'Remark' })).status).toBe(200);
    await t.as('super').patch(`/centres/${nagpur.id}`, { is_active: true });
    expect((await t.as('super').delete(`/centres/${nagpur.id}`)).body.message).toMatch(/has 1 batch\. Switch it off instead/);
  });

  it('never waits for an end in another system', async () => {
    for (const m of await milestonesOf(t, A.batchId)) expect(m.blockers.join()).not.toMatch(/ended/);
  });
});

describe('one centre', () => {
  it('is a filter of batches, the course table, invoices, payments, POs and both dashboards', async () => {
    for (const { batchId } of [A, B]) {
      const v = await t.as('user').post(`/batches/${batchId}/verifications`, { kind: 'COMMENCEMENT', event_date: '2027-01-01' });
      await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {});
      const inv = await t.as('user').post(`/batch-milestones/${(await milestonesOf(t, batchId))[0]!.id}/invoices`);
      expect(inv.status, JSON.stringify(inv.body)).toBe(201);
      /* Kept with the invoice; printed only when the wording of the Annexure says so. */
      expect(inv.body.data.content.batch.centre_name).toBe(batchId === A.batchId ? 'Pune East' : 'Nagpur');
      expect(inv.body.data.content.line.description).not.toMatch(/Pune|Nagpur/);
      await t.as('payment').post(`/invoices/${inv.body.data.id}/payments`, { amount: batchId === A.batchId ? 7000 : 5000, payment_date: '2027-01-02', payment_mode: 'NEFT' });
    }
    const template = (
      await t.as('super').post('/po-templates', { code: 'STD', name: 'Standard', content: { company_name: 'Test Vendor', company_address: 'Pune', number_format: 'T/{FY}/{SEQ:4}', batch_fields: ['BATCH', 'CENTRE'] } })
    ).body.data;
    expect((await t.as('super').post(`/po-template-versions/${template.versions[0].id}/activate`, {})).status).toBe(200);
    for (const { batchId } of [A, B]) expect((await t.as('user').post(`/batches/${batchId}/purchase-orders`)).status).toBe(201);

    for (const url of ['/batches', '/invoicing/batches', '/invoices', '/payments', '/purchase-orders', '/dashboard/batches'])
      for (const [c, name] of [[pune, 'Pune East'], [nagpur, 'Nagpur']] as const)
        expect((await data(`${url}?centre_id=${c.id}`)).map((x: { centre_name: string }) => x.centre_name), `${url} ${name}`).toEqual([name]);
    expect(await data('/invoicing/batches?search=nagpur')).toHaveLength(1);
    expect(await data('/batches?search=nagpur')).toHaveLength(1);

    expect(await data(`/dashboard/summary?centre_id=${pune.id}`, 'management')).toMatchObject({ total_batches: 1, total_generated_invoices: 1, total_payment_received: '7000.00' });
    expect((await data(`/invoicing/dashboard?centre_id=${nagpur.id}`, 'user')).received).toBe('5000.00');
  });

  it('has its totals on the management dashboard; batches without a centre come last', async () => {
    await t.as('super').patch(`/batches/${B.batchId}`, { centre_id: null, reason: 'Not known' });
    const list = await data('/dashboard/centres', 'management');
    expect(list.map((c: Record<string, unknown>) => [c.centre_name, c.total_batches, c.invoice_amount, c.received])).toEqual([
      ['Pune East', 1, '177000.00', '7000.00'],
      [null, 1, '177000.00', '5000.00'],
    ]);
    expect((await data('/dashboard/charts', 'management')).centre_wise).toHaveLength(2);
    expect((await t.as('user').get('/dashboard/centres')).status).toBe(403);
  });

  it('is on the invoice when the wording of the Annexure has it', async () => {
    const annexure = ((await data('/annexure-types')) as { id: string; code: string }[]).find((a) => a.code === 'ANNEXURE_1')!;
    expect((await t.as('super').patch(`/annexure-types/${annexure.id}`, { invoice_description: '{COURSE} – Batch {BATCH} – Centre {CENTRE} – {MILESTONE}' })).status).toBe(200);
    const [first] = await milestonesOf(t, A.batchId);
    const old = ((await data(`/invoices?batch_id=${A.batchId}`)) as { id: string }[])[0]!;
    const paid = ((await data(`/payments?batch_id=${A.batchId}`)) as { id: string }[])[0]!;
    await t.as('admin').post(`/payments/${paid.id}/reverse`, { reason: 'To issue it again' });
    expect((await t.as('super').post(`/invoices/${old.id}/cancel`, { reason: 'New wording' })).status).toBe(200);
    const again = await t.as('user').post(`/batch-milestones/${first!.id}/invoices`);
    expect(again.body.data.content.line.description).toMatch(/– Centre Pune East – /);
  });
});

describe('migration 0010 on a database that already has batches', () => {
  it('moves the centre of each batch into the list, once per centre', async () => {
    const db = await pgliteDatabase();
    const dir = path.join(__dirname, '../src/db/migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    const run = (f: string) => db.transaction((tx) => tx.exec(fs.readFileSync(path.join(dir, f), 'utf8')));
    for (const f of files.filter((x) => x < '0010')) await run(f);
    const add = (id: string, code: string | null, name: string | null, district: string | null, synced: string) =>
      db.query(
        `INSERT INTO batches (name, source, external_id, field_sources, centre_code, centre_name, district_name, last_synced_at)
         VALUES ($1, 'API', $1, '{"name": "API"}', $2, $3, $4, $5)`,
        [id, code, name, district, synced],
      );
    await add('b1', 'NC-1', 'Old name', 'Pune', '2026-12-01');
    await add('b2', 'nc-1', 'New name', 'Pune', '2026-12-02');
    await add('b3', 'NC-2', 'New name', 'Pune', '2026-12-02');
    await add('b4', null, 'No code', 'Nashik', '2026-12-02');
    await add('b5', null, 'No code', 'Pune', '2026-12-02');
    await add('b6', 'ONLY-CODE', null, null, '2026-12-02');
    await add('b7', null, null, null, '2026-12-02');
    await run(files.find((f) => f.startsWith('0010'))!);
    const { rows } = await db.query<Record<string, unknown>>(
      `SELECT b.name AS batch, c.code, c.name, c.district_name AS district, b.field_sources->>'centre_id' AS source
       FROM batches b LEFT JOIN centres c ON c.id = b.centre_id ORDER BY b.name`,
    );
    expect(rows.map((r) => [r.batch, r.code, r.name, r.district, r.source])).toEqual([
      ['b1', 'nc-1', 'New name', 'Pune', 'API'],
      ['b2', 'nc-1', 'New name', 'Pune', 'API'],
      ['b3', 'NC-2', 'New name', 'Pune', 'API'],
      ['b4', null, 'No code', 'Nashik', 'API'],
      ['b5', null, 'No code', 'Pune', 'API'],
      ['b6', 'ONLY-CODE', 'ONLY-CODE', null, 'API'],
      ['b7', null, null, null, null],
    ]);
    expect((await db.query('SELECT 1 FROM centres')).rows).toHaveLength(5);
    await db.close();
  });
});
