import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { annexureId, approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, milestonesOf, type TestContext } from './helpers/app';

/*
 * A batch whose invoicing is already configured: shown in the started courses as configured and read only, and changed only on
 * purpose, with a reason, as a new revision of its terms (OPEN_QUESTIONS Q-58). All values are made up.
 */
let t: TestContext;
let one: string;
let two: string;
beforeAll(async () => {
  t = await createTestContext();
  one = await annexureId(t.db, 'ANNEXURE_1');
  two = await annexureId(t.db, 'ANNEXURE_2');
  const bank = { bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch' };
  const co = await t.as('super').put('/company', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A', ...bank });
  expect(co.status, JSON.stringify(co.body)).toBe(200);
  expect((await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5' })).status).toBe(201);
});
afterAll(() => setToday('2026-12-18'));

const change = (id: string, body: object, who: 'super' | 'admin' | 'user' = 'super') => t.as(who).post(`/batches/${id}/revise-terms`, { reason: 'Configured wrongly', ...body });
const fee = (fee_per_student: string, over: object = {}) => ({ fee_per_student, fee_includes_gst: false, tax_treatment: 'TAXABLE', gst_rate: '18', ...over });
const shares = async (id: string) => (await milestonesOf(t, id)).map((m) => `${m.code} ${m.percentage} ${m.status}`);
const fees = async (courseId: string) =>
  (await t.db.query<{ annexure_type_id: string; fee: string; effective_from: string; effective_to: string | null; status: string }>(
    'SELECT annexure_type_id, fee_per_student::text AS fee, effective_from, effective_to, status FROM course_financial_configs WHERE course_id = $1 ORDER BY created_at, version', [courseId],
  )).rows;
async function invoiceFirst(batchId: string) {
  setToday('2027-01-05');
  const r = await t.as('super').post(`/batch-milestones/${(await milestonesOf(t, batchId))[0]!.id}/invoices`);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: string; invoice_number: string };
}

describe('the batch on an invoice', () => {
  it('is its batch id, in the description and the basis; a batch without one keeps its name', async () => {
    expect((await t.as('super').patch('/settings', { invoice_basis: '{PERCENTAGE}% of Batch {BATCH} ({QUANTITY} candidates)' })).status).toBe(200);
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { name: 'A name nobody goes by' });
    await t.db.query("UPDATE batches SET source = 'API', external_id = 'x-900', external_code = 'IPP-B-0900' WHERE id = $1", [batchId]);
    const issued = await invoiceFirst(batchId);
    const { content } = (await t.as('super').get(`/invoices/${issued.id}`)).body.data;
    expect(content.line.description).toContain('– Batch IPP-B-0900 –');
    expect(content.basis).toContain('of Batch IPP-B-0900 (');
    expect(content.line.description + content.basis).not.toContain('A name nobody goes by');

    const byHand = (await approvedBatch(t, 'ANNEXURE_1', { name: 'Entered by hand' })).batchId;
    const other = (await t.as('super').get(`/invoices/${(await invoiceFirst(byHand)).id}`)).body.data.content;
    expect(other.line.description).toContain('– Batch Entered by hand –');
    expect(other.basis).toContain('of Batch Entered by hand (');
    /* These two are no started courses of the tests below. */
    await t.db.query("UPDATE batches SET source = 'MANUAL' WHERE id = $1", [batchId]);
  });
});

describe('the started courses', () => {
  /* Batches as the synchronization leaves them (tests/started-batches.test.ts proves that part). */
  const fromThere = (id: string, code: string) => t.db.query("UPDATE batches SET source = 'API', external_id = $2, external_code = $2, external_started_at = now() WHERE id = $1", [id, code]);
  interface Row {
    id: string;
    name: string;
    state: string;
    waiting_from: string | null;
    needs: { code: string }[];
    configured: { revision: number; by: string | null; annexure_name: string; fee_per_student: string; milestones: { code: string; invoiced: boolean }[] } | null;
  }
  const list = async (query = '') => (await t.as('management').get(`/lobby${query}`)).body as { data: Row[]; meta: { total: number } };
  let done: string;
  let later: string;
  let first: string;

  it('lists every batch of the other system: those to configure on top, then the configured ones with what they follow', async () => {
    done = (await approvedBatch(t, 'ANNEXURE_1', { name: 'Configured already' })).batchId;
    await fromThere(done, 'IPP-B-1');
    const ids = await makeCourse(t);
    later = await makeBatch(t, ids, 'ANNEXURE_1', { name: 'Waits, later', start_date: '2027-02-01' });
    first = await makeBatch(t, ids, 'ANNEXURE_1', { name: 'Waits, first' });
    await fromThere(later, 'IPP-B-2');
    await fromThere(first, 'IPP-B-3');
    /* One entered here by hand is not a started course of the other system. */
    await approvedBatch(t, 'ANNEXURE_1', { name: 'By hand' });

    const all = await list();
    expect(all.data.map((b) => [b.name, b.state])).toEqual([['Waits, first', 'WAITING'], ['Waits, later', 'WAITING'], ['Configured already', 'CONFIGURED']]);
    expect(all.meta.total).toBe(3);
    expect(all.data[1]).toMatchObject({ configured: null, waiting_from: '2027-01-01' });
    expect(all.data[1]!.needs.length).toBeGreaterThan(0);
    expect(all.data[2]).toMatchObject({
      needs: [],
      configured: { revision: 1, by: 'Test super', annexure_name: 'Annexure 1', fee_per_student: '10000.00', milestones: [{ code: 'M1', invoiced: false }, { code: 'M2', invoiced: false }, { code: 'M3', invoiced: false }] },
    });
    expect((await t.as('super').get('/lobby/count')).body.data).toEqual({ waiting: 2, configured: 1 });
  });

  it('can be shown by state, by name and in pages', async () => {
    expect((await list('?state=CONFIGURED')).data.map((b) => b.id)).toEqual([done]);
    expect((await list('?state=WAITING')).data.map((b) => b.id)).toEqual([first, later]);
    expect((await list('?search=ipp-b-2')).data.map((b) => b.id)).toEqual([later]);
    expect(await list('?limit=1&page=2')).toMatchObject({ data: [{ id: later }], meta: { total: 3 } });
    expect((await t.as('super').get('/lobby?state=OTHER')).status).toBe(422);
  });

  it('a configured batch is read only: its quantity is not changed by an ordinary edit', async () => {
    const r = await t.as('super').patch(`/batches/${done}`, { batch_quantity: 99, reason: 'Another quantity' });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/already configured, so these are read only: batch_quantity/);
    const waiting = await change(later, {});
    expect(waiting.status).toBe(409);
    expect(waiting.body.message).toBe('Only an approved batch can have its terms revised.');
  });
});

describe('changing a batch that is already configured', () => {
  it('needs the permission and a reason, and refuses a change that changes nothing', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    expect((await change(batchId, { annexure_type_id: two }, 'user')).status).toBe(403);
    expect((await t.as('super').post(`/batches/${batchId}/revise-terms`, { annexure_type_id: two })).status).toBe(422);
    const same = await change(batchId, { annexure_type_id: one });
    expect(same.status).toBe(409);
    expect(same.body.message).toBe('Nothing to change: the batch already has this configuration.');
  });

  it('takes another Annexure with its fee; the milestones follow, and the revision says who, why, before and after', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_1');
    /* A mark about the placement of Annexure 1 says nothing about the assessment of Annexure 2. */
    const m3 = (await milestonesOf(t, batchId))[2]!;
    await t.as('admin').post(`/batch-milestones/${m3.id}/not-eligible`, { reason: 'Placement not achieved' });

    const without = await change(batchId, { annexure_type_id: two });
    expect(without.status).toBe(409);
    expect(without.body.message).toMatch(/No active financial configuration/);
    expect((await t.as('super').get(`/batches/${batchId}`)).body.data.annexure_name).toBe('Annexure 1');

    const r = await change(batchId, { annexure_type_id: two, fee: fee('11800.00', { fee_includes_gst: true }) });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.message).toBe('Configuration of the batch changed.');
    expect(r.body.data).toMatchObject({ annexure_name: 'Annexure 2', snapshot: { revision: 2, reason: 'Configured wrongly', terms: { annexure: { code: 'ANNEXURE_2' }, financial: { fee_per_student: '11800.00' } } } });
    expect(await shares(batchId)).toEqual(['M1 40.00 NOT_DUE', 'M2 30.00 NOT_DUE', 'M3 20.00 NOT_DUE', 'M4 10.00 NOT_DUE']);
    expect(await fees(courseId)).toEqual([
      { annexure_type_id: one, fee: '10000.00', effective_from: '2026-11-13', effective_to: null, status: 'ACTIVE' },
    ]);
    const log = (await t.db.query<{ user_name: string; reason: string; before: object; after: object }>("SELECT user_name, reason, before, after FROM audit_logs WHERE action = 'batch.terms_revision' AND record_id = $1", [batchId])).rows;
    expect(log).toEqual([
      {
        user_name: 'Test super', reason: 'Configured wrongly',
        before: expect.objectContaining({ revision: 1, annexure: 'Annexure 1', fee_per_student: '10000.00', fee_for_this_batch_only: false, fee_includes_gst: false }),
        after: expect.objectContaining({ revision: 2, annexure: 'Annexure 2', fee_per_student: '11800.00', fee_for_this_batch_only: true, fee_includes_gst: true }),
      },
    ]);
  });

  it('takes another Annexure in an ordinary edit too, with a reason; the log names each thing that changed, and only that', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_1');
    const edit = (body: object, who: 'super' | 'user' = 'super') => t.as(who).patch(`/batches/${batchId}`, body);
    const log = async () => (await t.db.query<{ action: string; reason: string; user_name: string; before: object; after: object }>("SELECT action, reason, user_name, before, after FROM audit_logs WHERE record_id = $1 AND action IN ('batch.update', 'batch.terms_revision') ORDER BY id", [batchId])).rows;
    expect((await edit({ annexure_type_id: two })).status).toBe(422);
    expect((await edit({ annexure_type_id: two, reason: 'Moved' }, 'user')).status).toBe(403);
    /* The course has no fee under it: nothing of the edit is kept. */
    expect((await edit({ annexure_type_id: two, remarks: 'Not kept', reason: 'Moved' })).status).toBe(409);
    expect(await log()).toEqual([]);
    await makeFinancialConfig(t, courseId, 'ANNEXURE_2');
    const r = await edit({ annexure_type_id: two, remarks: 'Kept', reason: 'Moved' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ annexure_name: 'Annexure 2', remarks: 'Kept', snapshot: { revision: 2, reason: 'Moved' } });
    expect((await change(batchId, { fee: fee('12000.00') })).status).toBe(200);
    const rows = await log();
    expect(rows.map((x) => [x.action, x.reason, x.user_name])).toEqual([['batch.update', 'Moved', 'Test super'], ['batch.terms_revision', 'Moved', 'Test super'], ['batch.terms_revision', 'Configured wrongly', 'Test super']]);
    expect(rows[0]).toMatchObject({ before: { remarks: null }, after: { remarks: 'Kept' } });
    expect(rows[0]!.after).not.toHaveProperty('annexure_name');
    expect(rows[1]).toMatchObject({ before: { annexure: 'Annexure 1' }, after: { annexure: 'Annexure 2' } });
    expect(rows[2]!.before).toEqual({ revision: 2, fee_per_student: '10000.00', fee_for_this_batch_only: false, fee_includes_gst: true, course_fee_version: 1 });
    expect(rows[2]!.after).toEqual({ revision: 3, snapshot_id: expect.any(String), fee_per_student: '12000.00', fee_for_this_batch_only: true, fee_includes_gst: false, course_fee_version: null });
    /* With an invoice the Annexure is fixed here as well. */
    expect((await edit({ annexure_type_id: one, reason: 'Back' })).status).toBe(200);
    await invoiceFirst(batchId);
    expect((await edit({ annexure_type_id: two, reason: 'Again' })).status).toBe(409);
  });

  it('a new fee is of this batch alone: its course and every other batch keep theirs, and it stays until it is changed', async () => {
    const { batchId, courseId, programId } = await approvedBatch(t, 'ANNEXURE_1');
    const other = await makeBatch(t, { programId, courseId }, 'ANNEXURE_1');
    await t.as('super').post(`/batches/${other}/approve`);
    expect((await change(batchId, { fee: fee('12000.00', { gst_rate: '101' }) })).status).toBe(422);
    expect((await change(batchId, { fee: fee('12000.00') })).status).toBe(200);
    expect((await change(batchId, { fee: fee('12000') })).body.message).toBe('Nothing to change: the batch already has this configuration.');
    expect((await change(batchId, { fee: fee('12500.00') })).status).toBe(200);
    expect(await fees(courseId)).toEqual([{ annexure_type_id: one, fee: '10000.00', effective_from: '2026-11-13', effective_to: null, status: 'ACTIVE' }]);
    const of = async (id: string) => (await t.as('super').get(`/batches/${id}`)).body.data.snapshot;
    expect(await of(batchId)).toMatchObject({ revision: 3, terms: { financial: { fee_per_student: '12500.00', own_fee: true, config_id: null } } });
    expect((await t.db.query('SELECT financial_config_id FROM batch_financial_snapshots WHERE batch_id = $1 AND revision = 3', [batchId])).rows).toEqual([{ financial_config_id: null }]);
    expect(await of(other)).toMatchObject({ revision: 1, terms: { financial: { fee_per_student: '10000.00' } } });
    /* A batch configured later takes the fee of the course. */
    const next = await makeBatch(t, { programId, courseId }, 'ANNEXURE_1');
    await t.as('super').post(`/batches/${next}/approve`);
    expect(await of(next)).toMatchObject({ revision: 1, terms: { financial: { fee_per_student: '10000.00' } } });

    /* Without a word about the fee it is kept; the course's is taken only when asked for. */
    expect((await change(batchId, {})).body.message).toBe('Nothing to change: the batch already has this configuration.');
    expect((await change(batchId, { fee: fee('9000.00'), course_fee: true })).status).toBe(422);
    expect((await change(batchId, { course_fee: true })).status).toBe(200);
    const back = await of(batchId);
    expect(back).toMatchObject({ revision: 4, terms: { financial: { fee_per_student: '10000.00', version: 1 } } });
    expect(back.terms.financial.own_fee).toBeUndefined();
  });

  it('is refused a fee that a course could not have either', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    for (const wrong of [fee('12000.00', { gst_rate: '51' }), fee('12000.00', { tax_treatment: 'EXEMPT' }), fee('12000.00', { tax_treatment: 'EXEMPT', gst_rate: '0', fee_includes_gst: true }), fee('0')])
      expect((await change(batchId, { fee: wrong })).status, JSON.stringify(wrong)).toBe(422);
  });

  it('charges a fee of its own as the course does: per month', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_1');
    await makeFinancialConfig(t, courseId, 'ANNEXURE_2', { pricing_method: 'PER_MONTH', billing_units: '3' });
    const financial = async () => (await t.as('super').get(`/batches/${batchId}`)).body.data.snapshot.terms.financial;
    expect((await change(batchId, { annexure_type_id: two, fee: fee('4000.00') })).status).toBe(200);
    expect(await financial()).toMatchObject({ own_fee: true, fee_per_student: '4000.00', pricing_method: 'PER_MONTH', billing_units: '3.00' });
    /* Under another Annexure it is no longer the batch's: the fee of the course there. */
    expect((await change(batchId, { annexure_type_id: one })).status).toBe(200);
    expect(await financial()).toMatchObject({ fee_per_student: '10000.00', pricing_method: 'PER_CANDIDATE', billing_units: null });
  });

  it('takes another pricing for the batch alone, and keeps it with the next amount', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_1');
    const financial = async () => (await t.as('super').get(`/batches/${batchId}`)).body.data.snapshot.terms.financial;
    expect((await change(batchId, { fee: fee('4000.00', { pricing_method: 'PER_MONTH' }) })).status).toBe(422);
    expect((await change(batchId, { fee: fee('4000.00', { pricing_method: 'PER_CANDIDATE', billing_units: '3' }) })).status).toBe(422);
    const monthly = fee('4000.00', { pricing_method: 'PER_MONTH', billing_units: '3' });
    expect((await change(batchId, { fee: monthly })).status).toBe(200);
    expect(await financial()).toMatchObject({ own_fee: true, fee_per_student: '4000.00', pricing_method: 'PER_MONTH', billing_units: '3.00' });
    expect((await change(batchId, { fee: monthly })).body.message).toBe('Nothing to change: the batch already has this configuration.');
    expect((await change(batchId, { fee: fee('5000.00') })).status).toBe(200);
    expect(await financial()).toMatchObject({ fee_per_student: '5000.00', pricing_method: 'PER_MONTH', billing_units: '3.00' });
    expect((await change(batchId, { fee: fee('12000.00', { pricing_method: 'PER_CANDIDATE', billing_units: null }) })).status).toBe(200);
    expect(await financial()).toMatchObject({ fee_per_student: '12000.00', pricing_method: 'PER_CANDIDATE', billing_units: null });
    expect(await fees(courseId)).toHaveLength(1);
  });

  it('changes the engagement order with a reason: alone without a new revision, and not at all when the rest is refused', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const now = async () => {
      const b = (await t.as('super').get(`/batches/${batchId}`)).body.data;
      return [b.engagement_order, b.snapshot.revision];
    };
    expect((await change(batchId, { engagement_order: 'TEST/WO/07' })).status).toBe(200);
    expect(await now()).toEqual(['TEST/WO/07', 1]);
    const log = (await t.db.query("SELECT reason, after FROM audit_logs WHERE action = 'batch.update' AND record_id = $1", [batchId])).rows;
    expect(log).toEqual([{ reason: 'Configured wrongly', after: { engagement_order: 'TEST/WO/07' } }]);
    expect((await change(batchId, { engagement_order: 'TEST/WO/08', fee: fee('12000.00', { gst_rate: '51' }) })).status).toBe(422);
    expect(await now()).toEqual(['TEST/WO/07', 1]);
    expect((await change(batchId, { engagement_order: 'TEST/WO/08', fee: fee('12000.00') })).status).toBe(200);
    expect(await now()).toEqual(['TEST/WO/08', 2]);
    expect((await change(batchId, { engagement_order: 'TEST/WO/09' }, 'user')).status).toBe(403);
  });

  it('starts no other batch that waits for a fee of the course', async () => {
    const { batchId, courseId, programId } = await approvedBatch(t, 'ANNEXURE_1');
    const waiting = await makeBatch(t, { programId, courseId }, 'ANNEXURE_2');
    await t.as('super').post(`/batches/${waiting}/approve`);
    expect(await milestonesOf(t, waiting)).toHaveLength(0);
    const r = await change(batchId, { annexure_type_id: two, fee: fee('11800.00', { fee_includes_gst: true }) });
    expect(r.body.message).toBe('Configuration of the batch changed.');
    expect(await milestonesOf(t, waiting)).toHaveLength(0);
  });

  it('never touches an issued invoice: the Annexure is fixed while there is one, and a new fee reaches the others only', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_1');
    await makeFinancialConfig(t, courseId, 'ANNEXURE_2');
    const invoice = await invoiceFirst(batchId);
    const stored = async () => (await t.db.query('SELECT * FROM invoices WHERE id = $1', [invoice.id])).rows[0];
    const before = await stored();
    const locked = await change(batchId, { annexure_type_id: two });
    expect(locked.status).toBe(409);
    expect(locked.body.message).toBe('M1 of this batch is already invoiced by Annexure 1. The Annexure can change only after that invoice is cancelled.');

    expect((await change(batchId, { fee: fee('12000.00') })).status).toBe(200);
    expect(await stored()).toEqual(before);
    const amounts = async () => {
      const row = (await t.as('super').get('/invoicing/batches?limit=200')).body.data.find((b: { id: string }) => b.id === batchId);
      return row.milestones.map((m: { amounts: { taxable: string } | null }) => m.amounts?.taxable ?? 'as invoiced');
    };
    /* 30 students: 50% of 10,000 as invoiced; 40% and 10% of 12,000. */
    expect(await amounts()).toEqual(['as invoiced', '144000.00', '36000.00']);

    /* Cancelled, the Annexure can change. */
    expect((await t.as('super').post(`/invoices/${invoice.id}/cancel`, { reason: 'Wrong Annexure' })).status).toBe(200);
    const r = await change(batchId, { annexure_type_id: two });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await milestonesOf(t, batchId)).map((m) => m.percentage)).toEqual(['40.00', '30.00', '20.00', '10.00']);
    expect(await stored()).toMatchObject({ status: 'CANCELLED', taxable_amount: '150000.00' });
  });

  it('cancels the issued invoices together with the change of the Annexure, when every one of them is named', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const invoice = await invoiceFirst(batchId);
    const get = async () => (await t.as('super').get(`/batches/${batchId}`)).body.data;
    const status = async () => (await t.db.query<{ status: string }>('SELECT status FROM invoices WHERE id = $1', [invoice.id])).rows[0]!.status;
    expect((await get()).invoices).toEqual([{ id: invoice.id, invoice_number: invoice.invoice_number, milestone_code: 'M1', has_payment: false }]);
    const swap = { annexure_type_id: two, fee: fee('11800.00'), cancel_invoices: [invoice.id] };
    /* Only for another Annexure, only what is there, and nothing is cancelled when the rest is refused. */
    expect((await change(batchId, { fee: fee('11800.00'), cancel_invoices: [invoice.id] })).status).toBe(422);
    expect((await change(batchId, { ...swap, cancel_invoices: [batchId] })).body.message).toMatch(/have changed meanwhile/);
    expect((await change(batchId, { annexure_type_id: two, cancel_invoices: [invoice.id] })).status).toBe(409);
    expect(await status()).toBe('ISSUED');
    /* A payment prevents it. */
    const paid = await t.as('super').post(`/invoices/${invoice.id}/payments`, { amount: '1000.00', payment_date: '2027-01-05', payment_mode: 'NEFT', transaction_reference: 'TEST-1' });
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect((await get()).invoices[0].has_payment).toBe(true);
    const held = await change(batchId, swap);
    expect(held.status).toBe(409);
    expect(held.body.message).toContain(`have been received on invoice ${invoice.invoice_number}. Reverse them`);
    const payment = (await t.db.query<{ id: string }>('SELECT id FROM invoice_payments WHERE invoice_id = $1', [invoice.id])).rows[0]!.id;
    const back = await t.as('super').post(`/payments/${payment}/reverse`, { reason: 'Entered wrongly' });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect((await get()).invoices[0].has_payment).toBe(false);

    const r = await change(batchId, swap);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ annexure_name: 'Annexure 2', invoices: [], snapshot: { revision: 2 } });
    expect((await milestonesOf(t, batchId)).map((m) => m.percentage)).toEqual(['40.00', '30.00', '20.00', '10.00']);
    expect((await t.db.query('SELECT status, cancel_reason, taxable_amount::text FROM invoices WHERE id = $1', [invoice.id])).rows).toEqual([{ status: 'CANCELLED', cancel_reason: 'Configured wrongly', taxable_amount: '150000.00' }]);
    const log = (await t.db.query<{ after: object }>("SELECT after FROM audit_logs WHERE action = 'batch.terms_revision' AND record_id = $1", [batchId])).rows;
    expect(log).toEqual([{ after: expect.objectContaining({ annexure: 'Annexure 2', cancelled_invoices: [invoice.invoice_number] }) }]);
    expect((await t.db.query("SELECT reason FROM audit_logs WHERE action = 'invoice.cancel' AND record_id = $1", [invoice.id])).rows).toEqual([{ reason: 'Configured wrongly' }]);
  });

  it('issues the invoices again on the new fee when asked to, also after the fee was changed; else they stay', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const first = await invoiceFirst(batchId);
    const all = async () => (await t.db.query<{ id: string; invoice_number: string; status: string; taxable: string; replaces: string | null }>('SELECT id, invoice_number, status, taxable_amount::text AS taxable, replaces_invoice_id AS replaces FROM invoices WHERE batch_id = $1 ORDER BY created_at', [batchId])).rows;
    const files = async () => (await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM documents WHERE owner_type = 'INVOICE'")).rows[0]!.n;
    expect((await change(batchId, { fee: fee('12000.00') })).status).toBe(200);
    expect((await all()).map((i) => [i.status, i.taxable])).toEqual([['ISSUED', '150000.00']]);
    /* All or nothing: a refused fee cancels and issues nothing. */
    const stored = await files();
    expect((await change(batchId, { fee: fee('13000.00', { gst_rate: '51' }), reissue_invoices: [first.id] })).status).toBe(422);
    expect((await change(batchId, { reissue_invoices: [batchId] })).status).toBe(409);
    expect((await change(batchId, { annexure_type_id: two, fee: fee('9000.00'), reissue_invoices: [first.id] })).status).toBe(422);
    expect(await all()).toHaveLength(1);
    expect(await files()).toBe(stored);

    /* The fee is 12,000 already; only the invoice was left behind. */
    const r = await change(batchId, { reissue_invoices: [first.id] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    let now = await all();
    expect(now.map((i) => [i.status, i.taxable, i.replaces])).toEqual([['CANCELLED', '150000.00', null], ['ISSUED', '180000.00', first.id]]);
    expect(r.body.message).toBe(`Configuration of the batch changed. Issued again: ${now[1]!.invoice_number}.`);
    expect((await change(batchId, { reissue_invoices: [now[1]!.id] })).body.message).toBe('Nothing to change: the batch already has this configuration.');
    expect(await all()).toHaveLength(2);

    /* Together with the new fee, and with the engagement order alone. */
    expect((await change(batchId, { fee: fee('14000.00'), reissue_invoices: [now[1]!.id] })).status).toBe(200);
    now = await all();
    expect(now.map((i) => i.taxable)).toEqual(['150000.00', '180000.00', '210000.00']);
    const order = await change(batchId, { engagement_order: 'TEST/WO/77', reissue_invoices: [now[2]!.id] });
    expect(order.status, JSON.stringify(order.body)).toBe(200);
    now = await all();
    expect(now.map((i) => i.status)).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED', 'ISSUED']);
    expect((await t.db.query("SELECT content->'buyer'->>'engagement_order' AS o FROM invoices WHERE id = $1", [now[3]!.id])).rows).toEqual([{ o: 'TEST/WO/77' }]);
    /* A payment prevents it. */
    expect((await t.as('super').post(`/invoices/${now[3]!.id}/payments`, { amount: '1000.00', payment_date: '2027-01-05', payment_mode: 'NEFT', transaction_reference: 'TEST-2' })).status).toBe(201);
    expect((await change(batchId, { fee: fee('15000.00'), reissue_invoices: [now[3]!.id] })).status).toBe(409);
    expect(await all()).toHaveLength(4);
  });

  it('regenerates one invoice after the fee was changed, and logs both numbers and amounts', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const first = await invoiceFirst(batchId);
    const again = (id: string, expected_total: string, who: 'super' | 'user' = 'super') => t.as(who).post(`/invoices/${id}/regenerate`, { reason: 'Fee was corrected', expected_total });
    const offered = async (id: string) => (await t.as('super').get(`/invoices/${id}`)).body.data.regenerate as { total: string; previous_fee: string; fee_per_student: string } | null;
    expect(await offered(first.id)).toBeNull();
    expect((await again(first.id, '177000.00')).status).toBe(409);
    expect((await change(batchId, { fee: fee('12000.00') })).status).toBe(200);
    expect(await offered(first.id)).toMatchObject({ previous_fee: '10000.00', fee_per_student: '12000.00', total: '212400.00' });
    const cell = ((await t.as('super').get('/invoicing/batches?limit=100')).body.data as { id: string; milestones: { regenerate: object | null }[] }[]).find((b) => b.id === batchId)!.milestones;
    expect(cell[0]!.regenerate).toMatchObject({ total: '212400.00' });
    expect(cell[1]!.regenerate).toBeNull();

    /* Another total than shown, or a user who may not: nothing happens. */
    expect((await again(first.id, '212400.01')).status).toBe(409);
    expect((await again(first.id, '212400.00', 'user')).status).toBe(403);
    expect((await t.as('super').get(`/invoices/${first.id}`)).body.data.status).toBe('ISSUED');

    const r = await again(first.id, '212400.00');
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const next = r.body.data as { id: string; invoice_number: string };
    expect(r.body.data).toMatchObject({ status: 'ISSUED', total_amount: '212400.00', replaces_invoice_id: first.id });
    expect((await t.as('super').get(`/invoices/${first.id}`)).body.data).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Fee was corrected', total_amount: '177000.00' });
    expect(await offered(next.id)).toBeNull();
    expect((await again(first.id, '212400.00')).status).toBe(409);

    /* The one row is in the history of both invoices and of the batch. */
    const row = {
      action: 'invoice.regenerate', reason: 'Fee was corrected',
      before: { invoice_number: first.invoice_number, fee_per_student: '10000.00', total_amount: '177000.00' },
      after: { invoice_number: next.invoice_number, fee_per_student: '12000.00', total_amount: '212400.00' },
    };
    for (const id of [first.id, next.id]) expect((await t.as('super').get(`/invoices/${id}/history`)).body.data.changes).toContainEqual(expect.objectContaining({ ...row, before: expect.objectContaining(row.before), after: expect.objectContaining(row.after) }));
    const log = (await t.as('super').get(`/batches/${batchId}/history`)).body.data as { action: string }[];
    expect(log.map((l) => l.action).filter((a) => a.startsWith('invoice.'))).toEqual(['invoice.regenerate', 'invoice.generate', 'invoice.cancel', 'invoice.generate']);

    /* Not while a payment is recorded. */
    expect((await change(batchId, { fee: fee('13000.00') })).status).toBe(200);
    expect((await t.as('super').post(`/invoices/${next.id}/payments`, { amount: '1000.00', payment_date: '2027-01-05', payment_mode: 'NEFT', transaction_reference: 'TEST-3' })).status).toBe(201);
    expect((await again(next.id, '230100.00')).status).toBe(409);
    expect((await t.as('super').get(`/invoices/${next.id}`)).body.data.status).toBe('ISSUED');
  });

  it('keeps the whole at 100% when payment terms change after an invoice', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_1');
    await invoiceFirst(batchId);
    const item = (sequence: number, percentage: string, eligibility_type: string, date_method: string, over: object = {}) => ({ sequence, code: `M${sequence}`, name: `Part ${sequence}`, percentage, eligibility_type, eligibility_condition: 'As agreed', date_method, ...over });
    const terms = async (parts: [string, string, string]) => {
      const set = await t.as('super').post('/milestone-configs', {
        annexure_type_id: one, course_id: courseId, name: `Terms ${parts.join('/')}`, effective_from: '2027-01-01',
        items: [
          item(1, parts[0], 'COMMENCEMENT', 'START_DATE'),
          item(2, parts[1], 'COMPLETION_CERTIFICATION', 'END_DATE'),
          item(3, parts[2], 'PLACEMENT', 'DAYS_FROM_END', { date_value: '90', placement_threshold: '75', required_verifications: ['PLACEMENT'] }),
        ],
      });
      expect(set.status, JSON.stringify(set.body)).toBe(201);
      const on = await t.as('super').post(`/milestone-configs/${set.body.data.id}/activate`, {});
      expect(on.status, JSON.stringify(on.body)).toBe(200);
      return set.body.data.id as string;
    };
    const wrong = await terms(['30', '50', '20']);
    const r = await change(batchId, { newest_terms: true });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/would add up to 120.00%, not 100%/);
    /* A new fee is not held up by them: the batch keeps its own. */
    expect((await change(batchId, { fee: fee('12000.00') })).status).toBe(200);
    expect((await milestonesOf(t, batchId)).map((m) => m.percentage)).toEqual(['50.00', '40.00', '10.00']);
    expect((await t.as('super').post(`/milestone-configs/${wrong}/deactivate`, { reason: 'Does not fit' })).status).toBe(200);
    await terms(['50', '30', '20']);
    expect((await change(batchId, { newest_terms: true })).status).toBe(200);
    expect((await milestonesOf(t, batchId)).map((m) => m.percentage)).toEqual(['50.00', '30.00', '20.00']);
  });

  it('keeps a milestone that has a history when the new Annexure has no place for it, as no receivable any more', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_2');
    await makeFinancialConfig(t, courseId, 'ANNEXURE_1');
    const m4 = (await milestonesOf(t, batchId))[3]!;
    expect((await t.as('user').patch(`/batch-milestones/${m4.id}/invoice-quantity`, { quantity: 28, reason: 'Two dropped out' })).status).toBe(200);
    const r = await change(batchId, { annexure_type_id: one });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await shares(batchId)).toEqual(['M1 50.00 DUE', 'M2 40.00 NOT_DUE', 'M3 10.00 NOT_DUE', 'M4 10.00 NOT_ELIGIBLE']);
    expect((await t.as('user').get(`/batch-milestones/${m4.id}/quantity-history`)).body.data).toHaveLength(1);
    const back = await t.as('admin').post(`/batch-milestones/${m4.id}/eligible-again`, { reason: 'Counted again' });
    expect(back.status).toBe(409);
    /* Back to Annexure 2 it has its place again. */
    expect((await change(batchId, { annexure_type_id: two })).status).toBe(200);
    expect((await milestonesOf(t, batchId))[3]).toMatchObject({ id: m4.id, percentage: '10.00', status: 'NOT_DUE', invoice_quantity: 28 });
  });
});
