import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { annexureId, createTestContext, makeCourse, makeFinancialConfig, milestonesOf, type RoleKey, needVerifications, type TestContext } from './helpers/app';

/*
 * One batch through the whole workflow of PRD §21, each step by the role that does it: API → approval → PO → verification →
 * quantity → tax invoice → payments → dashboard and reports. Then everything it was made from is changed, and what was issued
 * must stay exactly as it was. The last test checks that each event of PRD §23 left its audit row.
 *
 * Test rate 10,000 + 18% GST, 30 students, 01 Jan – 31 Mar 2027, client in the same state.
 */
let t: TestContext;
let server: http.Server;
let batchId: string;
let courseId: string;
let financialId: string;
let templateId: string;
const issued: { what: string; url: string; bytes: Buffer }[] = [];
const PDF = Buffer.from('%PDF-1.4\n% test evidence\n%%EOF');

type Json = Record<string, unknown> & { id: string };
const must = async (p: PromiseLike<{ status: number; body: { data: unknown } }>): Promise<Json> => {
  const r = await p;
  if (r.status >= 300) throw new Error(JSON.stringify(r.body));
  return r.body.data as Json;
};
const bytesOf = async (who: RoleKey, url: string): Promise<Buffer> => {
  const r = await (t.as(who).get(url) as request.Test).buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  expect(r.status).toBe(200);
  return r.body as Buffer;
};
const verify = async (kind: string, event_date: string, extra: object = {}, evidence?: string) => {
  const v = await must(t.as('user').post(`/batches/${batchId}/verifications`, { kind, event_date, ...extra }));
  if (evidence) await must(t.as('user').post(`/verifications/${v.id}/documents`).field('kind', evidence).attach('file', PDF, 'evidence.pdf'));
  return v;
};
const keep = async (what: string, url: string) => issued.push({ what, url, bytes: await bytesOf('user', url) });

beforeAll(async () => {
  t = await createTestContext();
  await needVerifications(t);
  const record = {
    batchId: 'EXT-WF-1', batchName: 'Workflow Batch', course: { code: 'WF1' }, qty: 30, dates: { start: '01/01/2027', end: '31/03/2027' }, annexure: 'annexure_1',
  };
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ items: [record] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
});
afterAll(async () => {
  setToday('2026-12-18');
  await new Promise<void>((r) => server.close(() => r()));
});

describe('the end-to-end workflow (PRD §21)', () => {
  it('1–2: the batch comes from the API as a draft, with the course configured', async () => {
    ({ courseId } = await makeCourse(t, { code: 'WF1' }));
    financialId = await makeFinancialConfig(t, courseId, 'ANNEXURE_1');
    const api = await must(
      t.as('super').post('/api-configs', {
        name: 'Batches', base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, endpoint: '/batches', auth_type: 'NONE', records_path: 'items',
        field_mapping: { external_id: 'batchId', name: 'batchName', course_code: 'course.code', batch_quantity: 'qty', start_date: 'dates.start', end_date: 'dates.end', annexure_code: 'annexure' },
        date_format: 'DD/MM/YYYY', sync_frequency_minutes: 60, is_enabled: true,
      }),
    );
    expect(await must(t.as('admin').post(`/api-configs/${api.id}/sync`))).toMatchObject({ status: 'SUCCESS', created: 1 });
    const list = await t.as('user').get('/batches?search=workflow');
    expect(list.body.data).toMatchObject([{ status: 'DRAFT', source: 'API', batch_quantity: 30 }]);
    batchId = list.body.data[0].id;
    await must(t.as('admin').patch(`/batches/${batchId}`, { remarks: 'Checked against the batch register' }));
  });

  it('3–4: approval makes the milestones; the PO comes from the active template', async () => {
    await must(t.as('super').post('/company-profiles', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune', state: 'Maharashtra', state_code: '27' }));
    await must(t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai', state: 'Maharashtra', state_code: '27' }));
    const template = (await must(
      t.as('super').post('/po-templates', { code: 'STD', name: 'Standard', content: { company_name: 'Test Vendor Pvt Ltd', company_address: '1 Test Road, Pune', number_format: 'SARTHI/PO/{FY}/{SEQ:4}' } }),
    )) as Json & { versions: { id: string }[] };
    templateId = template.id;
    await must(t.as('super').post(`/po-template-versions/${template.versions[0]!.id}/activate`, {}));
    await must(t.as('super').post(`/batches/${batchId}/approve`));
    expect((await milestonesOf(t, batchId)).map((m) => `${m.code} ${m.percentage}`)).toEqual(['M1 50.00', 'M2 40.00', 'M3 10.00']);
    const po = await must(t.as('user').post(`/batches/${batchId}/purchase-orders`));
    expect(po).toMatchObject({ po_number: 'SARTHI/PO/2026-27/0001', total_amount: '354000.00' });
    await keep('PO', `/purchase-orders/${po.id}/download`);
  });

  it('5–8: M1 is verified, its quantity corrected, and its invoice issued by the invoicing user', async () => {
    setToday('2027-01-05');
    const v = await verify('COMMENCEMENT', '2027-01-01');
    const m1 = (await milestonesOf(t, batchId))[0]!;
    expect(m1.can_generate).toBe(false);
    expect((await t.as('user').post(`/batch-milestones/${m1.id}/invoices`)).status).toBe(409);
    await must(t.as('admin').post(`/verifications/${v.id}/approve`, {}));
    await must(t.as('user').patch(`/batch-milestones/${m1.id}/invoice-quantity`, { quantity: 28, reason: 'Two did not join' }));
    const grid = await t.as('user').get('/invoicing/batches');
    expect(grid.body.data[0].milestones[0]).toMatchObject({ code: 'M1', can_generate: true, invoice_quantity: 28 });
    const inv = await must(t.as('user').post(`/batch-milestones/${m1.id}/invoices`));
    expect(inv).toMatchObject({ invoice_number: 'INV/2026-27/0001', quantity: 28, taxable_amount: '140000.00', total_amount: '165200.00' });
    await keep('M1 invoice', `/invoices/${inv.id}/download`);
  });

  it('9: payments in parts, one of them corrected, until the invoice is paid', async () => {
    const inv = (await t.as('payment').get('/invoices')).body.data[0] as Json;
    const pay = (amount: number) => must(t.as('payment').post(`/invoices/${inv.id}/payments`, { amount, payment_date: '2027-01-05', payment_mode: 'NEFT' }));
    const first = await pay(65000);
    expect(first.new_outstanding).toBe('100200.00');
    await must(t.as('admin').post(`/payments/${first.id}/correct`, { amount: 65200, payment_date: '2027-01-05', payment_mode: 'RTGS', reason: 'Amount mistyped' }));
    await pay(100000);
    expect((await t.as('payment').get(`/invoices/${inv.id}`)).body.data).toMatchObject({ received: '165200.00', outstanding: '0.00', payment_status: 'PAID' });
    expect((await milestonesOf(t, batchId))[0]!.status).toBe('PAID');
    const grid = (await t.as('user').get('/invoicing/batches')).body;
    expect(grid.meta.totals).toEqual({ ready: 0, invoiced: '165200.00', received: '165200.00', receivable: '0.00', overdue: '0.00' });
    expect(grid.data[0].milestones[0]).toMatchObject({ amounts: null, quantity_change: { previous_quantity: 30, new_quantity: 28 }, invoice: { received: '165200.00', outstanding: '0.00' } });
  });

  it('6–8 again: M2 on completion and certification; M3 only once 75% are placed', async () => {
    setToday('2027-04-01');
    for (const kind of ['COMPLETION', 'CERTIFICATION']) {
      const v = await verify(kind, '2027-03-31');
      await must(t.as('admin').post(`/verifications/${v.id}/approve`, {}));
    }
    const m2 = (await milestonesOf(t, batchId))[1]!;
    const inv = await must(t.as('user').post(`/batch-milestones/${m2.id}/invoices`));
    /* Its own quantity (BR-17): the 28 of M1 is not carried over. */
    expect(inv).toMatchObject({ invoice_number: 'INV/2027-28/0001', quantity: 30, total_amount: '141600.00' });
    await keep('M2 invoice', `/invoices/${inv.id}/download`);

    setToday('2027-07-15');
    const wrong = await verify('PLACEMENT', '2027-06-30', { placement: { successful_candidates: 28, employed: 10, self_employed: 2, in_both: 0 } }, 'placement_evidence');
    await must(t.as('admin').post(`/verifications/${wrong.id}/reject`, { reason: 'The list is incomplete' }));
    const v = await verify('PLACEMENT', '2027-06-30', { placement: { successful_candidates: 28, employed: 18, self_employed: 4, in_both: 1 } }, 'placement_evidence');
    await must(t.as('admin').post(`/verifications/${v.id}/approve`, {}));
    expect((await milestonesOf(t, batchId))[2]).toMatchObject({ status: 'DUE', can_generate: true, blockers: [] });
  });

  it('10: the dashboard and the reports show the same figures', async () => {
    const d = (await t.as('management').get('/dashboard/summary')).body.data;
    expect([d.total_invoice_amount, d.total_payment_received, d.total_outstanding_amount]).toEqual(['306800.00', '165200.00', '141600.00']);
    const r = await t.as('management').get('/reports/batch-wise-invoices');
    expect(r.body.meta.totals).toMatchObject({ invoice_amount: '306800.00', received: '165200.00', outstanding: '141600.00' });
  });
});

describe('what was issued stays as it was (BR-18, BR-20)', () => {
  it('after the rate, the template, the company profile and the Annexure name change', async () => {
    const annexure = await annexureId(t.db, 'ANNEXURE_1');
    const next = await must(t.as('super').post(`/financial-configs/${financialId}/new-version`));
    await must(
      t.as('super').put(`/financial-configs/${next.id}`, { fee_per_student: '15000.00', fee_includes_gst: false, gst_rate: '5', effective_from: '2027-06-01' }),
    );
    await must(t.as('super').post(`/financial-configs/${next.id}/activate`, { supersede: true }));
    const version = await must(t.as('super').post(`/po-templates/${templateId}/versions`, {}));
    await must(t.as('super').put(`/po-template-versions/${version.id}`, { company_name: 'Renamed Vendor Pvt Ltd', company_address: '99 New Road, Pune', number_format: 'NEW/PO/{FY}/{SEQ:4}' }));
    await must(t.as('super').post(`/po-template-versions/${version.id}/activate`, { reason: 'New letterhead' }));
    const profile = (await t.as('super').get('/company-profiles')).body.data[0] as Json;
    await must(t.as('super').put(`/company-profiles/${profile.id}`, { name: 'Renamed Vendor Pvt Ltd', address: '99 New Road, Pune', state: 'Maharashtra', state_code: '27' }));
    await must(t.as('super').patch(`/annexure-types/${annexure}`, { name: 'Annexure One' }));
    const set = (await t.as('super').get(`/milestone-configs?annexure_type_id=${annexure}`)).body.data[0] as Json;
    await must(t.as('super').post(`/milestone-configs/${set.id}/new-version`));

    for (const doc of issued) expect((await bytesOf('user', doc.url)).equals(doc.bytes), doc.what).toBe(true);
    const invoices = (await t.as('user').get('/invoices')).body.data as Json[];
    expect(invoices.map((i) => i.total_amount).sort()).toEqual(['141600.00', '165200.00']);

    /* The last milestone is still invoiced on the terms the batch was approved with, not on the new rate. */
    const m3 = (await milestonesOf(t, batchId))[2]!;
    expect(await must(t.as('user').post(`/batch-milestones/${m3.id}/invoices`))).toMatchObject({ taxable_amount: '30000.00', total_amount: '35400.00' });
  });

  it('a cancelled batch issues nothing more and keeps what it issued', async () => {
    const last = (await t.as('user').get('/invoices')).body.data[0] as Json;
    await must(t.as('admin').post(`/invoices/${last.id}/cancel`, { reason: 'Client asked for a new date' }));
    await must(t.as('admin').post(`/batches/${batchId}/cancel`, { reason: 'Test of BR-27' }));
    const m3 = (await milestonesOf(t, batchId))[2]!;
    expect((await t.as('user').post(`/batch-milestones/${m3.id}/invoices`)).status).toBe(409);
    expect((await t.as('user').get('/invoices')).body.data).toHaveLength(3);
    for (const doc of issued) expect((await bytesOf('user', doc.url)).equals(doc.bytes), doc.what).toBe(true);
  });
});

describe('audit history (PRD §23)', () => {
  it('has a row for each kind of event, with who, when and the values', async () => {
    const role = await must(t.as('super').post('/roles', { name: 'Auditor', permissions: ['audit.view'] }));
    await must(t.as('super').patch(`/roles/${role.id}`, { permissions: ['audit.view', 'reports.view'] }));
    const ids = await makeCourse(t, { code: 'WF2' });
    await must(t.as('admin').post('/batches', { program_id: ids.programId, course_id: ids.courseId, name: 'By hand', annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'), batch_quantity: 10, start_date: '2027-08-01', end_date: '2027-09-30' }));

    const EVENTS: Record<string, string[]> = {
      'financial configuration': ['financial_config.create', 'financial_config.update', 'financial_config.activate'],
      'Annexure configuration': ['annexure.update'],
      'milestone configuration': ['milestone_config.new_version'],
      'PO template creation and activation': ['po_template.create', 'po_template.activate'],
      'API synchronization': ['api.sync', 'batch.sync_create'],
      'manual batch creation': ['batch.create'],
      'batch information': ['batch.update'],
      'invoice generation': ['invoice.generate'],
      'invoice quantity': ['milestone.invoice_quantity'],
      'invoice cancellation': ['invoice.cancel'],
      'payment entry': ['payment.add'],
      'payment modification': ['payment.reverse', 'payment.replace'],
      RBAC: ['role.create', 'role.update'],
      'approval and rejection': ['batch.approve', 'verification.approve', 'verification.reject'],
      'placement verification': ['verification.submit'],
    };
    const log = (
      await t.db.query<{ action: string; entity: string; before: unknown; after: unknown; reason: string | null; user_id: string | null; user_name: string; created_at: Date; record_id: string | null }>(
        'SELECT action, entity, record_id, before, after, reason, user_id, user_name, created_at FROM audit_logs',
      )
    ).rows;
    const missing = Object.entries(EVENTS).flatMap(([event, actions]) => actions.filter((a) => !log.some((l) => l.action === a)).map((a) => `${event}: ${a}`));
    expect(missing).toEqual([]);
    const rowsOf = (actions: string[]) => log.filter((l) => actions.includes(l.action));
    for (const l of rowsOf(Object.values(EVENTS).flat())) {
      expect(l.user_id, l.action).toBeTruthy();
      expect(l.user_name, l.action).toMatch(/^Test /);
      expect(l.created_at, l.action).toBeInstanceOf(Date);
      expect(l.record_id, l.action).toBeTruthy();
    }
    /* A change has the value before and after; a correction or refusal has its reason. */
    for (const l of rowsOf(['financial_config.update', 'annexure.update', 'batch.update', 'milestone.invoice_quantity', 'role.update', 'payment.reverse', 'invoice.cancel'])) {
      expect(l.before, l.action).toBeTruthy();
      expect(l.after, l.action).toBeTruthy();
    }
    for (const l of rowsOf(['invoice.cancel', 'payment.reverse', 'payment.replace', 'verification.reject', 'milestone.invoice_quantity', 'batch.cancel']))
      expect(l.reason, l.action).toBeTruthy();
  });
});
