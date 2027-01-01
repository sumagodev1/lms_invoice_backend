import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildInvoiceContent } from '../src/domain/invoice';
import { setToday } from '../src/lib/dates';
import { renderTaxInvoice } from '../src/pdf/tax-invoice';
import { approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, type TestContext } from './helpers/app';

/*
 * The tax invoice in the layout of the client's sample of 2026-12-21: the engagement order of the client, the batch's order with
 * its date, and the programme, basis and declaration in the wording of the settings. All values are made up.
 */
let t: TestContext;
let clientId: string;
const COMPANY = {
  name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A',
  bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch',
};
const CLIENT = { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5', buyer_name: 'The Registrar' };

beforeAll(async () => {
  t = await createTestContext();
  expect((await t.as('super').put('/company', COMPANY)).status).toBe(200);
  const c = await t.as('super').post('/clients', CLIENT);
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  clientId = c.body.data.id;
  setToday('2027-01-01');
});
afterAll(() => setToday('2026-12-18'));

const issue = async (batchId: string) => {
  const m = (await t.as('super').get(`/batches/${batchId}`)).body.data.milestones[0] as { id: string };
  const r = await t.as('super').post(`/batch-milestones/${m.id}/invoices`);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.content;
};

describe('the references of the invoice', () => {
  it('keeps the engagement order with the client and the date with the batch order', async () => {
    expect((await t.as('super').put(`/clients/${clientId}`, { ...CLIENT, engagement_order: 'X'.repeat(201) })).status).toBe(422);
    const put = await t.as('super').put(`/clients/${clientId}`, { ...CLIENT, engagement_order: 'TEST/WO/01 dated 01/12/2026' });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.data.engagement_order).toBe('TEST/WO/01 dated 01/12/2026');
    expect((await approvedBatch(t, 'ANNEXURE_1', { client_po_number: 'PO-1', client_po_date: '2026-13-01' }).catch((e: Error) => e.message))).toContain('Client PO date');
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { engagement_order: null, client_po_number: 'PO-1', client_po_date: '2026-12-02', client_id: clientId });
    expect((await t.as('super').get(`/batches/${batchId}`)).body.data.client_po_date).toBe('2026-12-02');
    const c = await issue(batchId);
    expect(c.buyer).toMatchObject({ engagement_order: 'TEST/WO/01 dated 01/12/2026', buyer_name: 'The Registrar' });
    expect(c.po).toMatchObject({ number: 'PO-1', source: 'CLIENT', date: '2026-12-02' });
  });

  it('can change the date of an approved batch order, with a reason', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { client_po_number: 'PO-2' });
    expect((await t.as('super').patch(`/batches/${batchId}`, { client_po_date: '2026-12-03' })).status).toBe(422);
    const r = await t.as('super').patch(`/batches/${batchId}`, { client_po_date: '2026-12-03', reason: 'The date of the order was missing' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.client_po_date).toBe('2026-12-03');
  });
});

describe('the engagement order of one batch', () => {
  it('is filled in from the client in the started courses, kept on the batch, and printed before the client\'s', async () => {
    const ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    const batchId = await makeBatch(t, ids, 'ANNEXURE_1', { engagement_order: null });
    /* As the synchronization leaves a started batch (tests/started-batches.test.ts). */
    await t.db.query("UPDATE batches SET source = 'API', external_id = 'IPP-T-1', external_code = 'IPP-T-1', external_started_at = now() WHERE id = $1", [batchId]);
    const row = async () => ((await t.as('super').get('/lobby?state=WAITING')).body.data as { id: string }[]).find((b) => b.id === batchId);
    expect(await row()).toMatchObject({ engagement_order: null, client_engagement_order: 'TEST/WO/01 dated 01/12/2026', suggested_engagement_order: 'TEST/WO/01 dated 01/12/2026', suggested_from: 'CLIENT' });
    expect((await t.as('super').patch(`/batches/${batchId}`, { engagement_order: 'X'.repeat(201) })).status).toBe(422);
    const own = await t.as('super').patch(`/batches/${batchId}`, { engagement_order: 'TEST/WO/02 dated 05/12/2026' });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(await row()).toMatchObject({ engagement_order: 'TEST/WO/02 dated 05/12/2026' });
    expect((await t.as('super').post(`/lobby/${batchId}/configure`, {})).status).toBe(200);
    expect((await t.as('super').post(`/batches/${batchId}/approve`)).status).toBe(200);
    const c = await issue(batchId);
    expect(c.buyer.engagement_order).toBe('TEST/WO/02 dated 05/12/2026');
  });

  it('is filled in from the last batch when the client has none', async () => {
    expect((await t.as('super').put(`/clients/${clientId}`, { ...CLIENT, engagement_order: null })).status).toBe(200);
    const ids = await makeCourse(t);
    const batchId = await makeBatch(t, ids, 'ANNEXURE_1', { engagement_order: null });
    await t.db.query("UPDATE batches SET source = 'API', external_id = 'IPP-T-2', external_code = 'IPP-T-2', external_started_at = now() WHERE id = $1", [batchId]);
    const row = ((await t.as('super').get('/lobby?state=WAITING')).body.data as { id: string }[]).find((b) => b.id === batchId);
    expect(row).toMatchObject({ engagement_order: null, client_engagement_order: null, suggested_engagement_order: 'TEST/WO/02 dated 05/12/2026', suggested_from: 'LAST_BATCH' });
    /* The batch form asks the same, and the last Batch-wise Order that has a date. */
    const last = async () => (await t.db.query<{ number: string; date: string }>('SELECT client_po_number AS number, client_po_date AS date FROM batches WHERE client_po_number IS NOT NULL AND client_po_date IS NOT NULL ORDER BY updated_at DESC, id LIMIT 1')).rows[0] ?? null;
    expect((await t.as('super').get('/batches/engagement-order')).body.data).toEqual({ order: 'TEST/WO/02 dated 05/12/2026', from: 'LAST_BATCH', batch_order: await last() });
    expect((await t.as('super').put(`/clients/${clientId}`, { ...CLIENT, engagement_order: 'TEST/WO/01 dated 01/12/2026' })).status).toBe(200);
    expect((await t.as('super').get(`/batches/engagement-order?client_id=${clientId}`)).body.data).toEqual({ order: 'TEST/WO/01 dated 01/12/2026', from: 'CLIENT', batch_order: await last() });
    await t.db.query("UPDATE batches SET client_po_number = 'TEST/BO/1', client_po_date = '2026-12-16', updated_at = now() + interval '1 minute' WHERE id = $1", [batchId]);
    expect((await t.as('super').get('/batches/engagement-order')).body.data.batch_order).toEqual({ number: 'TEST/BO/1', date: '2026-12-16' });
    expect((await t.as('super').get('/batches/engagement-order?client_id=nope')).status).toBe(422);
  });
});

describe('the wording of the settings', () => {
  it('refuses an unknown placeholder and leaves out an empty basis or declaration', async () => {
    const bad = await t.as('super').patch('/settings', { invoice_basis: 'Basis: {FEE}' });
    expect(bad.status).toBe(422);
    expect(JSON.stringify(bad.body)).toContain('{FEE} is not known');
    expect((await t.as('super').patch('/settings', { invoice_programme: 'Always the same' })).status).toBe(422);
    expect((await t.as('super').patch('/settings', { invoice_programme: '{COURSE} – {CENTRE}', invoice_basis: null, invoice_declaration: null })).status).toBe(200);
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const c = await issue(batchId);
    /* No centre: that part is left out. */
    expect(c.programme).toMatch(/^Course \d+$/);
    expect(c).toMatchObject({ basis: null, declaration: null });
  });

  it('works the rate out of a fee that includes GST', async () => {
    expect((await t.as('super').patch('/settings', { invoice_basis: '{RATE} + GST = {RATE_WITH_GST} per {UNIT}, {QUANTITY} × {PERCENTAGE}%' })).status).toBe(200);
    const { batchId } = await approvedBatch(t, 'ANNEXURE_2');
    const m = (await t.as('super').get(`/batches/${batchId}`)).body.data.milestones[0] as { id: string };
    setToday('2027-02-20');
    const r = await t.as('super').post(`/batch-milestones/${m.id}/invoices`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const c = r.body.data.content;
    /* 10,000.00 including 18% GST: 8,474.58 excluding; 30 students: 2,54,237.29. */
    expect(c.line).toMatchObject({ unit_price: '10000.00', unit_price_excl: '8474.58', unit_price_incl: '10000.00', batch_value: '254237.29' });
    expect(c.basis).toBe('8,474.58 + GST = 10,000 per candidate, 30 × 40%');
  });
});

describe('the PDF', () => {
  it('runs onto a second page with long terms and keeps an invoice of the first layout readable', async () => {
    const terms = {
      annexure: { id: 'a', code: 'ANNEXURE_1', name: 'Annexure 1', workflow: 'ANNEXURE_1' },
      program: { id: 'p', name: 'Test Programme' },
      course: { id: 'c', name: 'Test Course', code: 'TC', category: null, duration_value: 1, duration_unit: 'MONTHS' },
      financial: { config_id: 'f', version: 1, fee_per_student: '1000.00', fee_includes_gst: false, pricing_method: 'PER_CANDIDATE', billing_units: null, tax_treatment: 'TAXABLE', gst_rate: '18.00', bid_reference: null, effective_from: '2026-11-13', effective_to: null },
      milestone_set: { id: 's', name: 'x', version: 1, effective_from: '2026-11-13', effective_to: null },
      milestones: [],
    };
    const content = buildInvoiceContent({
      number: 'TEST/0001', date: '2027-01-01', dueDate: '2027-01-31', terms, descriptionFormat: '{INSTALMENT} instalment ({PERCENTAGE}%) on {CONDITION} – Batch {BATCH}', snapshotRevision: 1,
      batch: { id: 'b', name: 'TB-1', batch_quantity: 10, approved_quantity: null, start_date: '2027-01-01', end_date: '2027-01-31', client_po_number: null, client_po_line_item: null },
      milestone: { id: 'm', sequence: 1, code: 'M1', name: 'Training Commencement', description: null, percentage: '50.00', eligibility_type: 'COMMENCEMENT', eligibility_condition: 'x', date_method: 'START_DATE', date_value: null, fixed_date: null, required_verifications: [], required_documents: [{ code: 'A', label: 'Attendance sheet' }], requires_approval: true, placement_threshold: null, not_payable_after_days: null, payment_terms_days: null, expected_date: '2027-01-01', invoice_quantity: 10 },
      seller: { id: 's', ...COMPANY, country: 'India', email: null, phone: null, signatory_name: null, signatory_designation: null, logo_document_id: null },
      buyer: { id: 'c', ...CLIENT, country: 'India', vendor_code: null, engagement_order: null },
      po: null, sacCode: null, termsAndConditions: 'A term of the test. '.repeat(250), footer: null, replaces: null,
      programmeFormat: '{COURSE} ({ANNEXURE}) – {DURATION}', basisFormat: null, declaration: 'Test declaration.',
    } as unknown as Parameters<typeof buildInvoiceContent>[0]);
    /* The sample of 2027-01-01. */
    expect(content).toMatchObject({ format: 3, documents: [], programme: 'Test Course (Annexure-I) – One Month' });
    expect(content.line.description).toBe('1st instalment (50%) on commencement – Batch TB-1');
    const pages = (pdf: Buffer) => pdf.toString('latin1').match(/\/Type \/Page\b/g)?.length ?? 0;
    expect(pages(await renderTaxInvoice(content, { logo: null }))).toBe(2);
    expect(pages(await renderTaxInvoice({ ...content, termsAndConditions: undefined, terms_and_conditions: null } as never, { logo: null }))).toBe(1);
  });
});
