import { createHash } from 'node:crypto';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one } from '../src/db/database';
import { annexure1 } from '../src/domain/invoicing/annexure1';
import { annexure2 } from '../src/domain/invoicing/annexure2';
import { taxBreakup, type RateTerms } from '../src/domain/invoicing/calculation';
import type { AnnexureWorkflow } from '../src/domain/invoicing/workflow';
import type { MilestoneTerms } from '../src/domain/milestones/types';
import { renderNumber } from '../src/domain/numbering';
import { jobOf, runJob } from '../src/jobs/jobs';
import { setToday } from '../src/lib/dates';
import { dec } from '../src/lib/money';
import { approvedBatch, createTestContext, milestonesOf, type TestContext } from './helpers/app';

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
afterAll(() => setToday('2026-12-18'));

const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

/* Test-only parties (not real companies or accounts). */
const COMPANY = {
  name: 'Test Vendor Pvt Ltd',
  address: '1 Test Road, Pune 411001',
  state: 'Maharashtra',
  state_code: '27',
  gstin: '27AAAAA0000A1Z5',
  pan: 'AAAAA0000A',
  bank_name: 'Test Bank',
  bank_account_name: 'Test Vendor Pvt Ltd',
  bank_account_number: '000000000000',
  bank_ifsc: 'TEST0000001',
  bank_branch: 'Test Branch',
  signatory_name: 'Test Signatory',
  signatory_designation: 'Director',
};
const CLIENT = {
  name: 'Test Client (same state)',
  billing_address: '2 Test Street, Mumbai 400001',
  state: 'Maharashtra',
  state_code: '27',
  gstin: '27BBBBB1111B1Z5',
  buyer_name: 'Test Buyer',
  vendor_code: 'V-0001',
};
const OTHER_STATE = { ...CLIENT, name: 'Test Client (other state)', state: 'Karnataka', state_code: '29', gstin: '29CCCCC2222C1Z5' };

const PLACED = { event_date: '2027-06-30', placement: { successful_candidates: 20, employed: 18, self_employed: 0, in_both: 0 } };
const submit = (batchId: string, body: object) => t.as('user').post(`/batches/${batchId}/verifications`, body);

describe('Annexure-specific calculation (PRD §7.5, §9.2)', () => {
  const fin: RateTerms = { fee_per_student: '20000.00', fee_includes_gst: false, pricing_method: 'PER_CANDIDATE', billing_units: null, tax_treatment: 'TAXABLE', gst_rate: '18.00' };
  const item = (sequence: number, eligibility_type: MilestoneTerms['eligibility_type'], percentage: string) =>
    ({ sequence, code: `M${sequence}`, name: `M${sequence}`, eligibility_type, percentage, required_verifications: [] }) as unknown as MilestoneTerms;
  const line = (w: AnnexureWorkflow, m: MilestoneTerms, quantity = 30) => w.invoiceLine({ financial: fin, milestone: m, quantity, description: '' }).gross.toFixed(2);

  it('reproduces the illustrative tables of both Annexures', () => {
    expect([line(annexure1(), item(1, 'COMMENCEMENT', '50')), line(annexure1(), item(2, 'COMPLETION_CERTIFICATION', '40')), line(annexure1(), item(3, 'PLACEMENT', '10'))])
      .toEqual(['300000.00', '240000.00', '60000.00']);
    expect([
      line(annexure2(), item(1, 'MID_COURSE', '40')),
      line(annexure2(), item(2, 'COMPLETION', '30')),
      line(annexure2(), item(3, 'ASSESSMENT', '20')),
      line(annexure2(), item(4, 'PLACEMENT', '10')),
    ]).toEqual(['240000.00', '180000.00', '120000.00', '60000.00']);
    expect(line(annexure2(), item(2, 'COMPLETION', '30'), 28)).toBe('168000.00');
  });

  it("an Annexure's service never invoices the other Annexure's milestones", () => {
    expect(() => line(annexure2(), item(1, 'COMMENCEMENT', '50'))).toThrow(/does not invoice/);
    expect(() => line(annexure1(), item(1, 'MID_COURSE', '40'))).toThrow(/does not invoice/);
  });

  it('splits GST into CGST + SGST within a state and IGST across states', () => {
    const excl = taxBreakup(dec('12345.67'), fin, '27', '27');
    expect(excl).toMatchObject({ supply_type: 'INTRA_STATE', taxable: '12345.67', cgst_rate: '9.00', cgst: '1111.11', sgst: '1111.11', igst: '0.00', gst: '2222.22', total: '14567.89' });
    expect(taxBreakup(dec('12345.67'), fin, '27', '29')).toMatchObject({ supply_type: 'INTER_STATE', igst_rate: '18.00', igst: '2222.22', cgst: '0.00', total: '14567.89' });
    const incl = taxBreakup(dec('28000'), { ...fin, fee_includes_gst: true }, '27', '27');
    expect(incl).toMatchObject({ taxable: '23728.81', cgst: '2135.60', sgst: '2135.59', gst: '4271.19', total: '28000.00' });
    expect(taxBreakup(dec('5000'), { ...fin, tax_treatment: 'EXEMPT', gst_rate: '0' }, '27', '29')).toMatchObject({ supply_type: 'NO_GST', gst: '0.00', total: '5000.00' });
  });
});

describe('the company and clients', () => {
  it('validates GSTIN, state code and bank details, and keeps them to the settings permission', async () => {
    const bad = await t.as('super').put('/company', { ...COMPANY, gstin: '29AAAAA0000A1Z5', bank_ifsc: 'BAD' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['body.bank_ifsc', 'body.gstin']);
    expect((await t.as('user').post('/clients', CLIENT)).status).toBe(403);
    expect((await t.as('user').get('/clients')).status).toBe(200);
  });
});

describe('Annexure 1 invoicing', () => {
  let batchId: string;
  let m1: string;
  let firstId: string;

  it('waits for the company and the client before issuing', async () => {
    ({ batchId } = await approvedBatch(t, 'ANNEXURE_1'));
    setToday('2027-01-05');
    await runJob(jobOf('milestone-refresh')!);
    m1 = (await milestonesOf(t, batchId))[0]!.id;
    const r = await t.as('user').post(`/batch-milestones/${m1}/invoices`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/Enter the company/);

    const co = await t.as('super').put('/company', COMPANY);
    expect(co.status).toBe(200);
    /* Saved again it is the same one: there is only one company. */
    const again = await t.as('super').put('/company', { ...COMPANY, phone: '000-0000000' });
    expect(again.body.data).toMatchObject({ id: co.body.data.id, phone: '000-0000000' });
    expect((await t.as('super').get('/company')).body.data.id).toBe(co.body.data.id);
    const cl = await t.as('super').post('/clients', CLIENT);
    expect(cl.body.data.is_default).toBe(true);
    const other = await t.as('super').post('/clients', OTHER_STATE);
    expect(other.body.data.is_default).toBe(false);
  });

  it('shows the batch in the grid with its configured milestones', async () => {
    const g = await t.as('user').get('/invoicing/batches?limit=200');
    expect(g.status).toBe(200);
    const row = g.body.data.find((b: { id: string }) => b.id === batchId);
    expect(row.milestones.map((m: { code: string; percentage: string; status: string }) => `${m.code} ${Number(m.percentage)}% ${m.status}`)).toEqual([
      'M1 50% DUE',
      'M2 40% NOT_DUE',
      'M3 10% NOT_DUE',
    ]);
    expect(g.body.meta.max_milestones).toBeGreaterThanOrEqual(3);
    /* What each would be invoiced at now, as its details say. */
    expect(row).toMatchObject({ quantity_limit: 30, centre_name: null });
    for (const m of row.milestones) {
      const d = (await t.as('user').get(`/batch-milestones/${m.id}/details`)).body.data;
      expect(m.amounts, m.code).toEqual({ taxable: d.amounts.taxable, gst: d.amounts.gst, total: d.amounts.total });
    }
    expect(row.milestones[0]).toMatchObject({ amounts: { taxable: '150000.00', gst: '27000.00', total: '177000.00' }, quantity_change: null });
    expect((await t.as('management').get('/invoicing/batches')).status).toBe(200);
  });

  it('shows what another quantity would be invoiced at, without saving it', async () => {
    const at = (q: string, who: 'user' | 'payment' = 'user') => t.as(who).get(`/batch-milestones/${m1}/quantity-preview?quantity=${q}`);
    expect((await at('28')).body.data).toEqual({
      quantity: 28,
      limit: 30,
      exceeds_limit: false,
      current: { quantity: 30, taxable: '150000.00', gst: '27000.00', total: '177000.00' },
      amounts: { taxable: '140000.00', gst: '25200.00', total: '165200.00' },
    });
    expect((await at('31')).body.data.exceeds_limit).toBe(true);
    for (const bad of ['0', '-1', '2.5', 'x', '']) expect((await at(bad)).status, bad).toBe(422);
    expect((await at('28', 'payment')).status).toBe(403);
    expect((await t.as('user').get(`/batch-milestones/${m1}/details`)).body.data).toMatchObject({ quantities: { invoice: 30 }, quantity_history: [] });
  });

  it("changes a milestone's quantity with a reason, recalculating the amount and GST; above the limit only with the permission", async () => {
    expect((await t.as('user').patch(`/batch-milestones/${m1}/invoice-quantity`, { quantity: 28 })).status).toBe(422);
    expect((await t.as('payment').patch(`/batch-milestones/${m1}/invoice-quantity`, { quantity: 28, reason: 'Two dropped out' })).status).toBe(403);
    const r = await t.as('user').patch(`/batch-milestones/${m1}/invoice-quantity`, { quantity: 28, reason: 'Two candidates dropped out' });
    expect(r.status).toBe(200);
    expect(r.body.data.quantities).toMatchObject({ original: 30, invoice: 28, source: 'MANUAL', limit: 30 });
    expect(r.body.data.amounts).toMatchObject({ from: 'CALCULATED', taxable: '140000.00', cgst: '12600.00', sgst: '12600.00', total: '165200.00' });
    expect(r.body.data.quantity_history[0]).toMatchObject({
      previous_quantity: 30, new_quantity: 28, previous_taxable: '150000.00', new_taxable: '140000.00', previous_total: '177000.00', new_total: '165200.00',
      reason: 'Two candidates dropped out', changed_by_name: 'Test user', exceeds_limit: false,
    });
    const over = await t.as('user').patch(`/batch-milestones/${m1}/invoice-quantity`, { quantity: 31, reason: 'Late joiner' });
    expect(over.status).toBe(403);
    const allowed = await t.as('super').patch(`/batch-milestones/${m1}/invoice-quantity`, { quantity: 31, reason: 'Late joiner, authorised' });
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.quantity_history[0]).toMatchObject({ new_quantity: 31, exceeds_limit: true });
    await t.as('super').patch(`/batch-milestones/${m1}/invoice-quantity`, { quantity: 28, reason: 'Late joiner did not join' });
    /* The grid follows: the amount on the new count, who changed it last and how often; the other milestones keep theirs. */
    const row = (await t.as('user').get('/invoicing/batches?limit=200')).body.data.find((b: { id: string }) => b.id === batchId);
    expect(row.milestones[0]).toMatchObject({
      invoice_quantity: 28, amounts: { taxable: '140000.00', gst: '25200.00', total: '165200.00' },
      quantity_change: { changes: 3, previous_quantity: 31, new_quantity: 28, changed_by_name: 'Test super' },
    });
    expect(row.milestones[1]).toMatchObject({ invoice_quantity: 30, quantity_change: null });
    const one = await t.as('user').get(`/invoicing/batches?limit=200&search=${encodeURIComponent(row.name)}`);
    expect(one.body.meta.totals).toEqual({ ready: 1, invoiced: '0.00', received: '0.00', receivable: '0.00', overdue: '0.00' });
    /* Someone who still sees the old amount does not issue the new one unseen. */
    const old = await t.as('user').post(`/batch-milestones/${m1}/invoices`, { expected_total: '177000.00' });
    expect(old.status).toBe(409);
    expect(old.body.message).toContain('₹1,65,200.00 for 28 students');
    expect((await t.as('user').post(`/batch-milestones/${m1}/invoices`, { expected_total: 'much' })).status).toBe(422);
    const others = await milestonesOf(t, batchId);
    expect(others.map((m) => m.invoice_quantity)).toEqual([28, 30, 30]);
  });

  it('issues the tax invoice with the Annexure 1 service, CGST + SGST, the next number and a stored PDF', async () => {
    expect((await t.as('payment').post(`/batch-milestones/${m1}/invoices`)).status).toBe(403);
    const r = await t.as('user').post(`/batch-milestones/${m1}/invoices`);
    expect(r.status).toBe(201);
    firstId = r.body.data.id;
    expect(r.body.data).toMatchObject({
      invoice_number: 'INV/2026-27/0001',
      invoice_date: '2027-01-05',
      due_date: '2027-02-04',
      status: 'ISSUED',
      workflow: 'ANNEXURE_1',
      milestone_code: 'M1',
      quantity: 28,
      supply_type: 'INTRA_STATE',
      taxable_amount: '140000.00',
      cgst_amount: '12600.00',
      sgst_amount: '12600.00',
      igst_amount: '0.00',
      total_amount: '165200.00',
      received: '0.00',
      outstanding: '165200.00',
      payment_status: 'PAYMENT_PENDING',
      po_reference: 'TEST/PO/0',
    });
    const c = r.body.data.content;
    expect(c.line.description).toMatch(/– Annexure 1 – Milestone 1 \(Training Commencement\) – Duration 3 months$/);
    expect(c.amount_in_words).toBe('Rupees One Lakh Sixty Five Thousand Two Hundred Only');
    /* The layout of the client's sample of 2026-12-21: the rate and batch value excluding GST, the programme, basis and declaration. */
    expect(c).toMatchObject({ format: 2, documents: [], declaration: expect.stringMatching(/^We declare that this invoice shows the actual price/) });
    expect(c.line).toMatchObject({ unit_price_excl: '10000.00', unit_price_incl: '11800.00', batch_value: '280000.00' });
    expect(c.programme).toMatch(/ \(Annexure 1\) – 3 months$/);
    expect(c.basis).toBe(`Basis: 50% of the total programme value of Batch ${c.batch.name} (28 candidates x Rs. 10,000 excl. GST; Rs. 11,800 incl. GST per candidate), payable on Training Commencement as per the MoU and the Annexure 1 financial bid.`);
    expect(c.seller).toMatchObject({ name: 'Test Vendor Pvt Ltd', gstin: '27AAAAA0000A1Z5', bank_ifsc: 'TEST0000001' });
    expect(c.buyer).toMatchObject({ name: 'Test Client (same state)', vendor_code: 'V-0001' });

    const ms = await milestonesOf(t, batchId);
    expect(ms[0]).toMatchObject({ status: 'GENERATED', can_generate: false });

    const file = await binary(t.as('payment').get(`/invoices/${firstId}/download`));
    expect(file.status).toBe(200);
    expect((file.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    const stored = (await one<{ sha256: string }>('SELECT d.sha256 FROM documents d JOIN invoices i ON i.document_id = d.id WHERE i.id = $1', [firstId], t.db))!;
    expect(createHash('sha256').update(file.body as Buffer).digest('hex')).toBe(stored.sha256);
  });

  it('refuses a second invoice, a quantity change after issue, and a milestone not yet due', async () => {
    const again = await t.as('user').post(`/batch-milestones/${m1}/invoices`);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('DUPLICATE');
    expect((await t.as('user').patch(`/batch-milestones/${m1}/invoice-quantity`, { quantity: 27, reason: 'One more left' })).status).toBe(409);
    const m2 = (await milestonesOf(t, batchId))[1]!.id;
    const early = await t.as('user').post(`/batch-milestones/${m2}/invoices`);
    expect(early.status).toBe(409);
    expect(early.body.error.details.map((d: { message: string }) => d.message)).toEqual(['Not due before 31/03/2027']);
  });

  it('keeps the placement an invoice was issued on', async () => {
    const other = (await approvedBatch(t, 'ANNEXURE_1')).batchId;
    setToday('2027-07-01');
    const v = await submit(other, PLACED);
    await t.as('user').post(`/verifications/${v.body.data.id}/documents`).field('kind', 'PLACEMENT_EVIDENCE').attach('file', Buffer.from('%PDF-1.4\n% test\n%%EOF\n'), 'placed.pdf');
    expect((await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {})).status).toBe(200);
    const m3 = (await milestonesOf(t, other))[2]!;
    expect(m3).toMatchObject({ can_generate: true, blockers: [] });
    const inv = await t.as('user').post(`/batch-milestones/${m3.id}/invoices`);
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect((await t.as('user').get(`/batch-milestones/${m3.id}/details`)).body.data).toMatchObject({ milestone: { needs_placement: true }, approvals: [{ status: 'APPROVED', placement_percentage: '90.00', decided_by_name: 'Test admin' }] });
    const w = await t.as('admin').post(`/verifications/${v.body.data.id}/withdraw`, { reason: 'Recounted' });
    expect(w.status).toBe(409);
    expect(w.body.message).toContain(inv.body.data.invoice_number);
    setToday('2027-01-05');
  });

  it('cancels with a reason (kept, unchangeable) and issues a replacement with a new number', async () => {
    expect((await t.as('user').post(`/invoices/${firstId}/cancel`, { reason: 'Wrong client' })).status).toBe(403);
    expect((await t.as('admin').post(`/invoices/${firstId}/cancel`, {})).status).toBe(422);
    const c = await t.as('admin').post(`/invoices/${firstId}/cancel`, { reason: 'Quantity to be corrected' });
    expect(c.status).toBe(200);
    expect(c.body.data).toMatchObject({ status: 'CANCELLED', payment_status: 'CANCELLED', outstanding: '0.00', cancel_reason: 'Quantity to be corrected' });
    await expect(t.db.query('UPDATE invoices SET total_amount = 1, taxable_amount = 1, gst_amount = 0, cgst_amount = 0, sgst_amount = 0 WHERE id = $1', [firstId])).rejects.toThrow(/history/);
    await expect(t.db.query('DELETE FROM invoices WHERE id = $1', [firstId])).rejects.toThrow(/history/);
    expect((await milestonesOf(t, batchId))[0]).toMatchObject({ status: 'DUE', can_generate: true });

    const q = await t.as('user').patch(`/batch-milestones/${m1}/invoice-quantity`, { quantity: 27, reason: 'One more candidate left' });
    expect(q.status).toBe(200);
    const r = await t.as('user').post(`/batch-milestones/${m1}/invoices`);
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ invoice_number: 'INV/2026-27/0002', replaces_invoice_id: firstId, quantity: 27, total_amount: '159300.00' });
    expect(r.body.data.content.replaces.invoice_number).toBe('INV/2026-27/0001');

    const details = await t.as('management').get(`/batch-milestones/${m1}/details`);
    expect(details.status).toBe(200);
    expect(details.body.data.invoices.map((i: { invoice_number: string; status: string }) => `${i.invoice_number} ${i.status}`)).toEqual([
      'INV/2026-27/0002 ISSUED',
      'INV/2026-27/0001 CANCELLED',
    ]);
    expect(details.body.data.approvals).toEqual([]);
    expect(details.body.data.amounts).toMatchObject({ from: 'INVOICE', total: '159300.00' });

    const h = await t.as('admin').get(`/invoices/${firstId}/history`);
    expect(h.body.data.changes.map((x: { action: string }) => x.action)).toEqual(['invoice.cancel', 'invoice.generate']);
    const list = await t.as('user').get(`/invoices?batch_id=${batchId}`);
    expect(list.body.meta.total).toBe(2);
    expect(list.body.meta.totals).toMatchObject({ total: '159300.00', received: '0.00', outstanding: '159300.00' });
  });

  it('a Not Eligible milestone and a cancelled batch issue nothing', async () => {
    const m3 = (await milestonesOf(t, batchId))[2]!.id;
    await t.as('admin').post(`/batch-milestones/${m3}/not-eligible`, { reason: 'Placement below 75% in the stipulated period' });
    const r = await t.as('user').post(`/batch-milestones/${m3}/invoices`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/Not eligible: Placement below 75%/);

    const other = await approvedBatch(t, 'ANNEXURE_1');
    await t.as('super').post(`/batches/${other.batchId}/cancel`, { reason: 'Batch dropped' });
    const om1 = (await milestonesOf(t, other.batchId))[0]!;
    expect(om1.status).toBe('CANCELLED');
    expect((await t.as('user').post(`/batch-milestones/${om1.id}/invoices`)).status).toBe(409);
  });
});

describe('Annexure 2 invoicing', () => {
  it('takes GST out of the inclusive rate, charges IGST across states and prints the client PO', async () => {
    const clients = (await t.as('super').get('/clients')).body.data as { id: string; state_code: string }[];
    const other = clients.find((c) => c.state_code === '29')!;
    const { batchId } = await approvedBatch(t, 'ANNEXURE_2', { client_id: other.id, client_po_number: '4500000001', client_po_line_item: '10' });
    setToday('2027-02-16');
    await runJob(jobOf('milestone-refresh')!);
    const m1 = (await milestonesOf(t, batchId))[0]!;
    expect(m1).toMatchObject({ expected_date: '2027-02-15', status: 'DUE', can_generate: true });
    const r = await t.as('user').post(`/batch-milestones/${m1.id}/invoices`);
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({
      workflow: 'ANNEXURE_2',
      supply_type: 'INTER_STATE',
      taxable_amount: '101694.92',
      igst_amount: '18305.08',
      cgst_amount: '0.00',
      total_amount: '120000.00',
      po_reference: '4500000001',
      client_name: 'Test Client (other state)',
    });
    expect(r.body.data.content.po).toMatchObject({ number: '4500000001', source: 'CLIENT', line_item: '10' });
    expect(r.body.data.content.line.description).toMatch(/– Annexure 2 – Milestone 1 \(Mid-Course\)/);
    expect(r.body.data.content.rate_note).toMatch(/includes GST at 18%/);
    const file = await binary(t.as('user').get(`/invoices/${r.body.data.id}/download`));
    expect((file.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
  });

  it('keeps the invoice number format to a valid one', async () => {
    const bad = await t.as('super').patch('/settings', { invoice_number_format: 'INV {SEQ}' });
    expect(bad.status).toBe(422);
    /* CGST Rule 46(b): 16 characters at most, letters, digits, - and /. */
    const long = await t.as('super').patch('/settings', { invoice_number_format: 'SARTHI/INV/{FY}/{SEQ:4}' });
    expect(long.status).toBe(422);
    expect(JSON.stringify(long.body)).toContain('makes 23, such as SARTHI/INV/2026-27/9999');
    expect((await t.as('super').patch('/settings', { invoice_number_format: 'INV_{YY}_{SEQ:4}' })).status).toBe(422);
    const good = await t.as('super').patch('/settings', { invoice_number_format: 'INV/{FY}/{SEQ:4}' });
    expect(good.status).toBe(200);
    expect(renderNumber('INV/{FY}/{SEQ:4}', '2026-12-18', 9999)).toHaveLength(16);
  });

  it('stops instead of issuing a number that has become too long', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const m1 = (await milestonesOf(t, batchId))[0]!;
    const last = async (n: number) => t.db.query("UPDATE number_sequences SET last_value = $1 WHERE series = 'INVOICE' AND scope = 'INV/2026-27/{SEQ}'", [n]);
    const before = (await t.db.query<{ n: number }>("SELECT last_value AS n FROM number_sequences WHERE series = 'INVOICE' AND scope = 'INV/2026-27/{SEQ}'")).rows[0]!.n;
    await last(9999);
    const r = await t.as('user').post(`/batch-milestones/${m1.id}/invoices`);
    expect(r.status).toBe(409);
    expect(r.body.message).toContain('INV/2026-27/10000, is longer than the 16 characters');
    await last(before);
    expect((await t.as('user').post(`/batch-milestones/${m1.id}/invoices`)).status).toBe(201);
  });

  it('prints the SAC code of the course, else the one in the settings, else none, and never changes an issued invoice', async () => {
    const issue = async () => {
      const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_1');
      return { courseId, milestone: (await milestonesOf(t, batchId))[0]!.id };
    };
    const generate = async (m: string) => (await t.as('user').post(`/batch-milestones/${m}/invoices`)).body.data;
    const shown = async (m: string) => (await t.as('user').get(`/batch-milestones/${m}/details`)).body.data.sac_code;

    const none = await issue();
    expect(await shown(none.milestone)).toBeNull();
    const first = await generate(none.milestone);
    expect(first.content.sac_code).toBeNull();

    for (const wrong of ['1234', '99', '9992931', '99A2']) expect((await t.as('super').patch('/settings', { invoice_sac_code: wrong })).status).toBe(422);
    expect((await t.as('super').patch('/settings', { invoice_sac_code: '999999' })).status).toBe(200);
    const general = await issue();
    expect(await shown(general.milestone)).toBe('999999');
    expect((await generate(general.milestone)).content.sac_code).toBe('999999');

    const own = await issue();
    expect((await t.as('super').patch(`/courses/${own.courseId}`, { sac_code: '12' })).status).toBe(422);
    const course = await t.as('super').patch(`/courses/${own.courseId}`, { sac_code: '9988' });
    expect(course.body.data.sac_code).toBe('9988');
    expect((await generate(own.milestone)).content.sac_code).toBe('9988');

    expect((await t.as('user').get(`/invoices/${first.id}`)).body.data.content.sac_code).toBeNull();
    expect(await shown(none.milestone)).toBeNull();
    expect((await t.as('super').patch('/settings', { invoice_sac_code: null })).status).toBe(200);
  });
});
