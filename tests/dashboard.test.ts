import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { approvedBatch, createTestContext, milestonesOf, type TestContext } from './helpers/app';

/*
 * Two batches, test rate 10,000 per student, 18% GST, 30 students, 01 Jan – 31 Mar 2027:
 *   A (Annexure 2, rate includes GST): M1 40% invoiced 1,20,000, paid 50,000; M2 30% (31 Mar) 90,000; M3 20% (31 Mar) 60,000;
 *     M4 10% (placement, 29 Jun) 30,000.
 *   B (Annexure 1, GST added): M1 50% invoiced 1,77,000, unpaid; M2 40% on 28 students (31 Mar) 1,32,160; M3 10% (29 Jun) 35,400.
 * Both invoices dated 16 Feb 2027, due 18 Mar 2027.
 */
let t: TestContext;
let A: { batchId: string; programId: string };
let B: { batchId: string; programId: string };
let bM2: string;
let bM3: string;

async function invoiceFirst(batchId: string, kind: string, eventDate: string) {
  const v = await t.as('user').post(`/batches/${batchId}/verifications`, { kind, event_date: eventDate });
  await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {});
  const m1 = (await milestonesOf(t, batchId))[0]!;
  const r = await t.as('user').post(`/batch-milestones/${m1.id}/invoices`);
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body.data as { id: string; total_amount: string };
}

beforeAll(async () => {
  t = await createTestContext();
  await t.as('super').post('/company-profiles', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune', state: 'Maharashtra', state_code: '27' });
  await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai', state: 'Maharashtra', state_code: '27' });
  A = await approvedBatch(t, 'ANNEXURE_2');
  B = await approvedBatch(t, 'ANNEXURE_1');
  setToday('2027-02-16');
  const ia = await invoiceFirst(A.batchId, 'MID_COURSE', '2027-02-15');
  await invoiceFirst(B.batchId, 'COMMENCEMENT', '2027-01-02');
  await t.as('payment').post(`/invoices/${ia.id}/payments`, { amount: 50000, payment_date: '2027-02-16', payment_mode: 'NEFT' });
  const ms = await milestonesOf(t, B.batchId);
  bM2 = ms[1]!.id;
  bM3 = ms[2]!.id;
  const q = await t.as('user').patch(`/batch-milestones/${bM2}/invoice-quantity`, { quantity: 28, reason: 'Two candidates dropped out' });
  if (q.status !== 200) throw new Error(JSON.stringify(q.body));
});
afterAll(() => setToday('2026-12-18'));

describe('Higher Authority dashboard (PRD §13)', () => {
  it('is for those given access: management sees it, invoicing and payment users do not', async () => {
    expect((await t.as('user').get('/dashboard/summary')).status).toBe(403);
    expect((await t.as('payment').get('/dashboard/batches')).status).toBe(403);
    expect((await t.as('management').get('/dashboard/summary')).status).toBe(200);
    expect((await t.as('user').get('/invoicing/dashboard')).status).toBe(200);
  });

  it('summary cards (§13.2)', async () => {
    const s = (await t.as('management').get('/dashboard/summary')).body.data;
    expect(s).toEqual({
      total_programs: 2,
      total_courses: 2,
      total_batches: 2,
      total_batch_student_quantity: 60,
      total_invoice_amount: '297000.00',
      total_payment_received: '50000.00',
      total_outstanding_amount: '247000.00',
      total_upcoming_receivables: '247000.00',
      upcoming_window_days: 30,
      total_overdue_amount: '0.00',
      total_generated_invoices: 2,
    });
  });

  it('every component follows the filters (§13.11)', async () => {
    const a = (await t.as('management').get(`/dashboard/summary?program_id=${A.programId}`)).body.data;
    expect(a).toMatchObject({ total_batches: 1, total_invoice_amount: '120000.00', total_payment_received: '50000.00', total_outstanding_amount: '70000.00' });
    const partly = (await t.as('management').get('/dashboard/summary?payment_status=PARTIALLY_PAID')).body.data;
    expect(partly).toMatchObject({ total_generated_invoices: 1, total_invoice_amount: '120000.00' });
    const march = (await t.as('management').get('/dashboard/summary?from=2027-03-01&to=2027-03-31')).body.data;
    expect(march).toMatchObject({ total_batches: 2, total_generated_invoices: 0, total_invoice_amount: '0.00' });
    expect((await t.as('management').get('/dashboard/summary?payment_status=SETTLED')).status).toBe(422);
  });

  it('batch, program and course overviews (§13.3–13.5)', async () => {
    const b = await t.as('management').get('/dashboard/batches');
    expect(b.body.data.map((x: { invoice_amount: string; received: string; outstanding: string; student_quantity: number }) =>
      [x.student_quantity, x.invoice_amount, x.received, x.outstanding])).toEqual(
      expect.arrayContaining([[30, '120000.00', '50000.00', '70000.00'], [30, '177000.00', '0.00', '177000.00']]),
    );
    expect(b.body.meta.totals).toMatchObject({ invoice_amount: '297000.00', outstanding: '247000.00' });

    const d = (await t.as('management').get(`/dashboard/batches/${B.batchId}`)).body.data;
    expect(d.batch).toMatchObject({ original_quantity: 30, annexure_code: 'ANNEXURE_1' });
    expect(d.milestones.map((m: { milestone_code: string; amount_source: string; invoice_quantity: number; invoice_amount: string }) =>
      `${m.milestone_code} ${m.amount_source} ${m.invoice_quantity} ${m.invoice_amount}`)).toEqual([
      'M1 INVOICE 30 177000.00',
      'M2 EXPECTED 28 132160.00',
      'M3 EXPECTED 30 35400.00',
    ]);
    expect(d.milestones[0].configuration.percentage).toBe('50.00');
    expect(d.quantity_history).toMatchObject([{ milestone_code: 'M2', previous_quantity: 30, new_quantity: 28, reason: 'Two candidates dropped out' }]);
    expect(d.payments).toEqual([]);
    expect((await t.as('management').get(`/dashboard/batches/${A.batchId}`)).body.data.payments).toHaveLength(1);

    const p = (await t.as('management').get('/dashboard/programs')).body.data;
    expect(p).toHaveLength(2);
    expect(p.find((x: { program_id: string }) => x.program_id === A.programId)).toMatchObject({
      total_courses: 1, total_batches: 1, total_student_quantity: 30, invoice_amount: '120000.00', received: '50000.00', outstanding: '70000.00',
      upcoming_receivables: '70000.00',
    });
    expect((await t.as('management').get('/dashboard/courses')).body.data).toHaveLength(2);
  });

  it('student quantities show only the configured milestone columns (§13.6)', async () => {
    const q = await t.as('management').get('/dashboard/quantities');
    expect(q.body.meta.columns.map((c: { label: string }) => c.label)).toEqual(['M1', 'M2', 'M3', 'M4']);
    const b = q.body.data.find((x: { batch_id: string }) => x.batch_id === B.batchId);
    expect(b).toMatchObject({ original_quantity: 30 });
    expect(b.milestones.map((m: { quantity: number }) => m.quantity)).toEqual([30, 28, 30]);
  });

  it('milestone-wise overview and the outstanding sections (§13.7, §13.10)', async () => {
    const m = await t.as('management').get('/dashboard/milestones?limit=50');
    expect(m.body.meta.total).toBe(7);
    const a1 = m.body.data.find((x: { batch_id: string; milestone_code: string }) => x.batch_id === A.batchId && x.milestone_code === 'M1');
    expect(a1).toMatchObject({ status: 'PARTIALLY_PAID', due_date: '2027-03-18', invoice_amount: '120000.00', received: '50000.00', outstanding: '70000.00' });

    await t.as('admin').post(`/batch-milestones/${bM3}/not-eligible`, { reason: 'Placement below 75% in the stipulated period' });
    const o = (await t.as('management').get('/dashboard/outstanding')).body.data;
    expect([o.due_for_generation.count, o.payment_pending.count, o.partially_paid.count, o.overdue.count, o.fully_paid.count, o.not_eligible.count]).toEqual([0, 1, 1, 0, 0, 1]);
    expect(o.payment_pending.amount).toBe('177000.00');
    expect(o.partially_paid.amount).toBe('70000.00');
    expect(o.not_eligible.rows[0]).toMatchObject({ milestone_code: 'M3', not_eligible_reason: 'Placement below 75% in the stipulated period', invoice_amount: null });
  });

  it('receivables for the next 7 and 30 days count each milestone once and leave out Not Eligible and overdue (§13.8–13.9)', async () => {
    setToday('2027-03-25');
    await t.as('super').post('/jobs/milestone-refresh/run');
    const r7 = (await t.as('management').get('/dashboard/receivables?days=7')).body.data;
    expect(r7).toMatchObject({ from: '2027-03-25', to: '2027-04-01' });
    expect(r7.rows.map((x: { batch_id: string; milestone_code: string; category: string; expected_payment_amount: string }) =>
      `${x.batch_id === A.batchId ? 'A' : 'B'} ${x.milestone_code} ${x.category} ${x.expected_payment_amount}`).sort()).toEqual([
      'A M2 EXPECTED_NOT_INVOICED 90000.00',
      'A M3 EXPECTED_NOT_INVOICED 60000.00',
      'B M2 EXPECTED_NOT_INVOICED 132160.00',
    ]);
    expect(r7.totals).toMatchObject({ count: 3, expected_payment_amount: '282160.00', invoiced_payment_pending: '0.00' });
    const b2 = r7.rows.find((x: { milestone_code: string; batch_id: string }) => x.batch_id === B.batchId);
    expect(b2).toMatchObject({ expected_student_quantity: 28, expected_invoice_amount: '112000.00', gst: '20160.00', expected_total_amount: '132160.00' });
    const r30 = (await t.as('management').get('/dashboard/receivables?days=30')).body.data;
    expect(r30.totals.expected_payment_amount).toBe('282160.00');
    expect((await t.as('management').get('/dashboard/receivables?days=14')).status).toBe(422);

    const s = (await t.as('management').get('/dashboard/summary')).body.data;
    expect(s).toMatchObject({ total_overdue_amount: '247000.00', total_upcoming_receivables: '282160.00' });
  });

  it('chart data (§13.12)', async () => {
    const c = (await t.as('management').get('/dashboard/charts')).body.data;
    expect(c.program_wise).toHaveLength(2);
    expect(c.annexure_wise.map((x: { annexure_code: string; invoice_amount: string }) => `${x.annexure_code} ${x.invoice_amount}`).sort()).toEqual([
      'ANNEXURE_1 177000.00',
      'ANNEXURE_2 120000.00',
    ]);
    expect(c.monthly_invoices).toEqual([{ month: '2027-02', count: 2, amount: '297000.00' }]);
    expect(c.monthly_collection).toEqual([{ month: '2027-02', received: '50000.00' }]);
    expect(c.overdue_summary[0]).toEqual({ age: '1–30 days', count: 2, amount: '247000.00' });
    expect(c.upcoming.next_7_days.expected_payment_amount).toBe('282160.00');
  });

  it('the invoicing dashboard shows what needs doing', async () => {
    const d = (await t.as('user').get('/invoicing/dashboard')).body.data;
    expect(d).toMatchObject({ invoices: 2, invoice_amount: '297000.00', overdue_amount: '247000.00' });
    expect(d.status_counts).toMatchObject({ OVERDUE: 2, NOT_ELIGIBLE: 1 });
  });
});
