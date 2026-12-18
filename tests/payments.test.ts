import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { dec, money } from '../src/lib/money';
import { approvedBatch, createTestContext, milestonesOf, type TestContext } from './helpers/app';

let t: TestContext;
const PDF = Buffer.from('%PDF-1.4\n% test-only document\n%%EOF\n');

/* Test-only parties (not real companies or accounts). */
beforeAll(async () => {
  t = await createTestContext();
  const co = await t.as('super').post('/company-profiles', {
    name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5',
  });
  if (co.status !== 201) throw new Error(JSON.stringify(co.body));
  const cl = await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27' });
  if (cl.status !== 201) throw new Error(JSON.stringify(cl.body));
});
afterAll(() => setToday('2026-12-18'));

async function issuedInvoice(annexure: 'ANNEXURE_1' | 'ANNEXURE_2', kind: string, eventDate: string, today: string) {
  const { batchId } = await approvedBatch(t, annexure);
  setToday(today);
  const v = await t.as('user').post(`/batches/${batchId}/verifications`, { kind, event_date: eventDate });
  await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {});
  const m1 = (await milestonesOf(t, batchId))[0]!;
  const inv = await t.as('user').post(`/batch-milestones/${m1.id}/invoices`);
  if (inv.status !== 201) throw new Error(JSON.stringify(inv.body));
  return { batchId, milestoneId: m1.id, invoice: inv.body.data as { id: string; invoice_number: string; total_amount: string; due_date: string } };
}

const pay = (invoiceId: string, body: object, who: 'user' | 'payment' | 'admin' | 'management' | 'super' = 'payment') =>
  t.as(who).post(`/invoices/${invoiceId}/payments`, body);

describe('payments received (PRD §12)', () => {
  let invoiceId: string;
  let batchId: string;
  let p1: string;
  let p2: string;
  let p4: string;

  it('records partial payments, each with the outstanding before and after it', async () => {
    const r = await issuedInvoice('ANNEXURE_2', 'MID_COURSE', '2027-02-15', '2027-02-16');
    invoiceId = r.invoice.id;
    batchId = r.batchId;
    expect(r.invoice).toMatchObject({ total_amount: '120000.00', due_date: '2027-03-18' });

    expect((await pay(invoiceId, { amount: 50000, payment_date: '2027-02-16', payment_mode: 'NEFT' }, 'management')).status).toBe(403);
    const bad = await pay(invoiceId, { amount: 0, payment_date: '2027-02-17', payment_mode: 'NEFT' });
    expect(bad.status).toBe(422);
    const checks = await pay(invoiceId, { amount: '120000.01', payment_date: '2027-02-17', payment_mode: 'BARTER' });
    expect(checks.status).toBe(422);
    expect(checks.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['body.amount', 'body.payment_date', 'body.payment_mode']);
    expect(checks.body.error.details.find((d: { field: string }) => d.field === 'body.amount').message).toMatch(/1,20,000.00 outstanding/);

    const a = await pay(invoiceId, { amount: 50000, payment_date: '2027-02-16', payment_mode: 'neft', transaction_reference: 'UTR-TEST-0001', remarks: 'First instalment' });
    expect(a.status).toBe(201);
    p1 = a.body.data.id;
    expect(a.body.data).toMatchObject({
      transaction_number: 'SARTHI/PAY/2026-27/00001',
      entry_type: 'PAYMENT',
      status: 'ACTIVE',
      amount: '50000.00',
      payment_mode: 'NEFT',
      previous_outstanding: '120000.00',
      new_outstanding: '70000.00',
      invoice_number: r.invoice.invoice_number,
      milestone_code: 'M1',
      added_by_name: 'Test payment',
      updated_by: null,
    });
    expect((await milestonesOf(t, batchId))[0]!.status).toBe('PARTIALLY_PAID');

    const b = await pay(invoiceId, { amount: 40000, payment_date: '2027-02-16', payment_mode: 'RTGS', transaction_reference: 'UTR-TEST-0002' }, 'user');
    expect(b.status).toBe(201);
    p2 = b.body.data.id;
    expect(b.body.data).toMatchObject({ previous_outstanding: '70000.00', new_outstanding: '30000.00' });

    const list = await t.as('user').get(`/invoices?batch_id=${batchId}`);
    expect(list.body.data[0]).toMatchObject({ received: '90000.00', outstanding: '30000.00', payment_status: 'PARTIALLY_PAID' });
  });

  it('keeps the invoice while payments stand: cancelling it is refused', async () => {
    const c = await t.as('admin').post(`/invoices/${invoiceId}/cancel`, { reason: 'Wrong client' });
    expect(c.status).toBe(409);
    expect(c.body.message).toMatch(/Payments of ₹90,000.00/);
  });

  it('edits a payment by reversing it and recording the correction, never by overwriting', async () => {
    const body = { amount: 35000, payment_date: '2027-02-16', payment_mode: 'RTGS', transaction_reference: 'UTR-TEST-0002', reason: 'Amount keyed wrongly' };
    expect((await t.as('payment').post(`/payments/${p2}/correct`, body)).status).toBe(403);
    expect((await t.as('admin').post(`/payments/${p2}/correct`, { ...body, reason: undefined })).status).toBe(422);
    const c = await t.as('admin').post(`/payments/${p2}/correct`, body);
    expect(c.status).toBe(200);
    expect(c.body.data.replaced).toMatchObject({
      id: p2, status: 'REVERSED', amount: '40000.00', reversed_by_transaction_number: 'SARTHI/PAY/2026-27/00003',
      replaced_by_transaction_number: 'SARTHI/PAY/2026-27/00004', reversal_reason: 'Amount keyed wrongly', updated_by_name: 'Test admin',
    });
    p4 = c.body.data.payment.id;
    expect(c.body.data.payment).toMatchObject({
      transaction_number: 'SARTHI/PAY/2026-27/00004', amount: '35000.00', replaces_payment_id: p2, previous_outstanding: '70000.00', new_outstanding: '35000.00',
    });

    const again = await t.as('admin').post(`/payments/${p2}/reverse`, { reason: 'Twice' });
    expect(again.status).toBe(409);
    const all = (await t.as('payment').get(`/invoices/${invoiceId}/payments`)).body.data;
    expect(all.payments.map((p: { transaction_number: string; entry_type: string; amount: string; new_outstanding: string; status: string }) =>
      `${p.transaction_number.slice(-5)} ${p.entry_type} ${p.amount} → ${p.new_outstanding} ${p.status}`)).toEqual([
      '00001 PAYMENT 50000.00 → 70000.00 ACTIVE',
      '00002 PAYMENT 40000.00 → 30000.00 REVERSED',
      '00003 REVERSAL 40000.00 → 70000.00 REVERSAL',
      '00004 PAYMENT 35000.00 → 35000.00 ACTIVE',
    ]);
    const reversal = all.payments[2];
    expect((await t.as('admin').post(`/payments/${reversal.id}/reverse`, { reason: 'Undo the undo' })).status).toBe(409);
    expect(all.invoice).toMatchObject({ received: '85000.00', outstanding: '35000.00', payment_status: 'PARTIALLY_PAID' });

    await expect(t.db.query('UPDATE invoice_payments SET amount = 1 WHERE id = $1', [p1])).rejects.toThrow(/history/);
    await expect(t.db.query('DELETE FROM invoice_payments WHERE id = $1', [p1])).rejects.toThrow(/history/);
  });

  it('a full payment makes the invoice and milestone Paid; nothing more is accepted', async () => {
    const r = await pay(invoiceId, { amount: '35000.00', payment_date: '2027-02-16', payment_mode: 'CHEQUE', transaction_reference: '000123' });
    expect(r.status).toBe(201);
    expect(r.body.data.new_outstanding).toBe('0.00');
    expect((await milestonesOf(t, batchId))[0]!.status).toBe('PAID');
    const more = await pay(invoiceId, { amount: 1, payment_date: '2027-02-16', payment_mode: 'CHEQUE' });
    expect(more.status).toBe(422);
    expect(more.body.error.details[0].message).toMatch(/fully paid/);

    const up = await t.as('payment').post(`/payments/${r.body.data.id}/documents`).attach('file', PDF, 'cheque-scan.pdf');
    expect(up.status).toBe(201);
    expect(up.body.data.documents).toMatchObject([{ kind: 'PAYMENT_PROOF', file_name: 'cheque-scan.pdf' }]);
    expect((await t.as('management').get(`/payment-documents/${up.body.data.documents[0].id}/download`)).status).toBe(200);
    expect((await t.as('payment').post(`/payments/${p2}/documents`).attach('file', PDF, 'old.pdf')).status).toBe(409);

    const details = await t.as('management').get(`/batch-milestones/${(await milestonesOf(t, batchId))[0]!.id}/details`);
    expect(details.body.data.payments).toHaveLength(5);
    expect(details.body.data.invoice).toMatchObject({ received: '120000.00', outstanding: '0.00', payment_status: 'PAID' });
  });

  it('keeps the transaction history, filterable, with totals, and in the invoice history', async () => {
    expect((await t.as('payment').get('/payments')).status).toBe(200);
    const all = await t.as('management').get(`/payments?invoice_id=${invoiceId}`);
    expect(all.body.meta).toMatchObject({ total: 5, totals: { received: '120000.00' } });
    const active = await t.as('management').get(`/payments?invoice_id=${invoiceId}&status=ACTIVE`);
    expect(active.body.data.map((p: { amount: string }) => p.amount)).toEqual(['35000.00', '35000.00', '50000.00']);
    expect((await t.as('management').get(`/payments?search=utr-test-0001`)).body.meta.total).toBe(1);
    expect((await t.as('management').get(`/payments/${p4}`)).body.data.replaces_transaction_number).toBe('SARTHI/PAY/2026-27/00002');

    const h = await t.as('admin').get(`/invoices/${invoiceId}/history`);
    expect(h.body.data.changes.map((x: { action: string }) => x.action)).toEqual(
      expect.arrayContaining(['invoice.generate', 'payment.add', 'payment.reverse', 'payment.replace', 'document.upload']),
    );
    expect(h.body.data.payments).toHaveLength(5);
  });
});

describe('overdue, reversal and cancellation', () => {
  it('an unpaid invoice past its due date is Overdue; after reversing its payments it can be cancelled', async () => {
    const { batchId, invoice } = await issuedInvoice('ANNEXURE_1', 'COMMENCEMENT', '2027-01-02', '2027-01-05');
    expect(invoice.due_date).toBe('2027-02-04');
    const p = await pay(invoice.id, { amount: 1000, payment_date: '2027-01-05', payment_mode: 'UPI' });
    expect(p.status).toBe(201);

    setToday('2027-02-05');
    await t.as('super').post('/jobs/milestone-refresh/run');
    expect((await milestonesOf(t, batchId))[0]!.status).toBe('OVERDUE');
    const row = (await t.as('user').get(`/invoices?batch_id=${batchId}`)).body.data[0];
    expect(row).toMatchObject({ payment_status: 'OVERDUE', received: '1000.00' });
    expect((await t.as('user').get(`/invoices?payment_status=OVERDUE&batch_id=${batchId}`)).body.meta.total).toBe(1);

    const r = await t.as('admin').post(`/payments/${p.body.data.id}/reverse`, { reason: 'Payment belonged to another invoice' });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('REVERSED');
    const c = await t.as('admin').post(`/invoices/${invoice.id}/cancel`, { reason: 'Issued to the wrong client' });
    expect(c.status).toBe(200);
    expect((await pay(invoice.id, { amount: 10, payment_date: '2027-02-05', payment_mode: 'UPI' })).status).toBe(409);
  });

  it('payment settings: modes and overpayment are configurable', async () => {
    expect((await t.as('super').patch('/settings', { payment_modes: [] })).status).toBe(422);
    expect((await t.as('super').patch('/settings', { payment_modes: ['NEFT', 'neft'] })).status).toBe(422);
    expect((await t.as('super').patch('/settings', { payment_number_format: 'PAY-{SEQ' })).status).toBe(422);
    const s = await t.as('super').patch('/settings', { payment_modes: ['NEFT', 'BANK_TRANSFER'], payment_allow_overpayment: true });
    expect(s.status).toBe(200);

    const { invoice } = await issuedInvoice('ANNEXURE_1', 'COMMENCEMENT', '2027-01-02', '2027-01-05');
    expect((await pay(invoice.id, { amount: 10, payment_date: '2027-01-05', payment_mode: 'UPI' })).status).toBe(422);
    const over = await pay(invoice.id, { amount: '200000.00', payment_date: '2027-01-05', payment_mode: 'BANK_TRANSFER' });
    expect(over.status).toBe(201);
    expect(over.body.data.new_outstanding).toBe(money(dec(invoice.total_amount).minus('200000')));
    expect((await t.as('user').get(`/invoices/${invoice.id}`)).body.data.payment_status).toBe('PAID');
  });
});
