import ExcelJS from 'exceljs';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { renderReportWorkbook } from '../src/excel/report';
import { columnWidths, fitSize, openDoc } from '../src/pdf/kit';
import { EXPORT_LIMIT } from '../src/modules/reports/reports.service';
import { approvedBatch, createTestContext, milestonesOf, type TestContext } from './helpers/app';

/*
 * The batches of the dashboard tests (test rate 10,000, 18% GST, 30 students, 01 Jan – 31 Mar 2027), plus a wrong payment:
 *   A (Annexure 2, rate includes GST): M1 invoiced 1,20,000 (taxable 1,01,694.92), client in another state → IGST. Payments:
 *     50,000 on 16 Feb, 9,000 on 16 Feb (reversed on 02 Mar), 20,000 on 02 Mar → received 70,000, outstanding 50,000.
 *   B (Annexure 1, GST added): M1 invoiced 1,50,000 + 27,000 = 1,77,000, client in the same state → CGST + SGST; unpaid.
 *     M2 changed to 28 students: 1,12,000 + 20,160 = 1,32,160. M3 Not Eligible.
 * Both invoices dated 16 Feb 2027, due 18 Mar 2027. "Today" is 02 Mar 2027 unless a test says otherwise.
 */
let t: TestContext;
let A: { batchId: string; programId: string; courseId: string };
let centre: { id: string };
let B: { batchId: string; programId: string; courseId: string };

type Body = { data: Record<string, string | number | null>[]; meta: Record<string, never> & { total: number; totals: Record<string, string | number>; columns: { key: string; label: string }[]; filters: { label: string; value: string }[] } };
const report = async (key: string, query = '', who: 'management' | 'user' | 'payment' = 'management'): Promise<Body> => {
  const r = await t.as(who).get(`/reports/${key}${query}`);
  if (r.status !== 200) throw new Error(`${key}: ${JSON.stringify(r.body)}`);
  return r.body as Body;
};
const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (x: Buffer) => chunks.push(x));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
async function sheetOf(bytes: Buffer) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(bytes as unknown as ArrayBuffer);
  return book.worksheets[0]!;
}

async function invoiceFirst(batchId: string, kind: string, eventDate: string) {
  const v = await t.as('user').post(`/batches/${batchId}/verifications`, { kind, event_date: eventDate });
  await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {});
  const r = await t.as('user').post(`/batch-milestones/${(await milestonesOf(t, batchId))[0]!.id}/invoices`);
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return r.body.data as { id: string };
}

beforeAll(async () => {
  t = await createTestContext();
  const must = async (p: PromiseLike<{ status: number; body: { data: { id: string } } }>) => {
    const r = await p;
    if (r.status >= 300) throw new Error(JSON.stringify(r.body));
    return r.body.data;
  };
  await must(t.as('super').post('/company-profiles', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune', state: 'Maharashtra', state_code: '27' }));
  await must(t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai', state: 'Maharashtra', state_code: '27' }));
  const other = await must(t.as('super').post('/clients', { name: 'Other State Client', billing_address: '3 Test Street, Bengaluru', state: 'Karnataka', state_code: '29' }));
  centre = await must(t.as('super').post('/centres', { name: 'Test Centre Pune', code: 'TC-1', district_name: 'Pune' }));
  A = await approvedBatch(t, 'ANNEXURE_2', { client_id: other.id, centre_id: centre.id });
  B = await approvedBatch(t, 'ANNEXURE_1');

  const template = await must(
    t.as('super').post('/po-templates', {
      code: 'STD', name: 'Standard', content: { company_name: 'Test Vendor Pvt Ltd', company_address: '1 Test Road, Pune', number_format: 'SARTHI/PO/{FY}/{SEQ:4}' },
    }),
  ) as unknown as { versions: { id: string }[] };
  await must(t.as('super').post(`/po-template-versions/${template.versions[0]!.id}/activate`, {}));

  setToday('2027-02-16');
  const ia = await invoiceFirst(A.batchId, 'MID_COURSE', '2027-02-15');
  await invoiceFirst(B.batchId, 'COMMENCEMENT', '2027-01-02');
  const wrongPo = await must(t.as('user').post(`/batches/${B.batchId}/purchase-orders`));
  await must(t.as('admin').post(`/purchase-orders/${wrongPo.id}/cancel`, { reason: 'Wrong template' }));
  await must(t.as('user').post(`/batches/${B.batchId}/purchase-orders`));
  await must(t.as('payment').post(`/invoices/${ia.id}/payments`, { amount: 50000, payment_date: '2027-02-16', payment_mode: 'NEFT', transaction_reference: '=HYPERLINK("x")' }));
  const wrong = await must(t.as('payment').post(`/invoices/${ia.id}/payments`, { amount: 9000, payment_date: '2027-02-16', payment_mode: 'UPI' }));
  setToday('2027-03-02');
  await must(t.as('admin').post(`/payments/${wrong.id}/reverse`, { reason: 'Belongs to another invoice' }));
  await must(t.as('payment').post(`/invoices/${ia.id}/payments`, { amount: 20000, payment_date: '2027-03-02', payment_mode: 'CHEQUE' }));
  const ms = await milestonesOf(t, B.batchId);
  await must(t.as('user').patch(`/batch-milestones/${ms[1]!.id}/invoice-quantity`, { quantity: 28, reason: 'Two candidates dropped out' }));
  await must(t.as('admin').post(`/batch-milestones/${ms[2]!.id}/not-eligible`, { reason: 'Placement below 75% in the stipulated period' }));
});
afterAll(() => setToday('2026-12-18'));

describe('access', () => {
  it('the screen needs reports.view, a file needs reports.export too', async () => {
    const list = await t.as('user').get('/reports');
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(17);
    expect((await t.as('payment').get('/reports/gst-summary')).status).toBe(200);
    expect((await t.as('user').get('/reports/gst-summary/export?format=xlsx')).status).toBe(403);
    expect((await t.as('payment').get('/reports/gst-summary/export?format=pdf')).status).toBe(403);
    expect((await t.as('management').get('/reports/gst-summary/export?format=pdf')).status).toBe(200);
    expect((await t.as('management').get('/reports/payroll')).status).toBe(404);
  });

  it('refuses a filter the report cannot apply instead of ignoring it', async () => {
    const field = async (path: string) => {
      const r = await t.as('management').get(`/reports/${path}`);
      expect(r.status).toBe(422);
      return r.body.error.details[0].field;
    };
    expect(await field('po-generation?milestone_code=M1')).toBe('query.milestone_code');
    expect(await field('gst-summary?status=PAID')).toBe('query.status');
    expect(await field('outstanding-payments?status=PAID')).toBe('query.status');
    expect(await field('gst-summary?from=2027-03-01&to=2027-02-01')).toBe('query.to');
    expect(await field('gst-summary?colour=red')).toBeTruthy();
    expect((await t.as('management').get('/reports/gst-summary/export?format=csv')).status).toBe(422);
  });
});

describe('the sixteen reports (PRD §15), and the one by centre', () => {
  it('1–3, 5: batch, program, course and Annexure-wise add up to the same invoices', async () => {
    const totals = { invoices: 2, taxable_amount: '251694.92', gst_amount: '45305.08', invoice_amount: '297000.00', received: '70000.00', outstanding: '227000.00' };
    for (const key of ['batch-wise-invoices', 'program-wise-invoices', 'course-wise-invoices', 'centre-wise-invoices', 'annexure-wise-invoices']) {
      const r = await report(key);
      expect(r.data, key).toHaveLength(2);
      expect(r.meta.totals, key).toMatchObject({ ...totals, student_quantity: 60 });
    }
    const dashboard = (await t.as('management').get('/dashboard/summary')).body.data;
    expect([dashboard.total_invoice_amount, dashboard.total_payment_received, dashboard.total_outstanding_amount]).toEqual([totals.invoice_amount, totals.received, totals.outstanding]);

    const one = await report('batch-wise-invoices', `?program_id=${A.programId}`);
    expect(one.data).toMatchObject([{ student_quantity: 30, invoice_amount: '120000.00', received: '70000.00', outstanding: '50000.00' }]);
    expect(one.meta.filters.map((f) => f.label)).toEqual(['As on', 'Program']);
  });

  it('by centre: what each is invoiced, what has no centre in a row of its own, and every report for one centre', async () => {
    const r = await report('centre-wise-invoices');
    expect(r.data.map((x) => [x.centre_name, x.district_name, x.batches, x.invoice_amount, x.received])).toEqual([
      ['Test Centre Pune', 'Pune', 1, '120000.00', '70000.00'],
      ['Centre not known', null, 1, '177000.00', '0.00'],
    ]);
    for (const { key } of (await t.as('management').get('/reports')).body.data as { key: string }[]) {
      const all = await report(key);
      const here = await report(key, `?centre_id=${centre.id}`);
      expect(here.meta.filters.map((f) => `${f.label}: ${f.value}`), key).toContain('Centre: Test Centre Pune');
      expect(here.data.length, key).toBeLessThanOrEqual(all.data.length);
      for (const row of here.data) if ('centre_name' in row) expect(row.centre_name, key).toBe('Test Centre Pune');
    }
    expect((await report('batch-wise-invoices', `?centre_id=${centre.id}`)).data).toMatchObject([{ invoice_amount: '120000.00' }]);
    /* The column is there when a batch of the report has a centre, and not otherwise. */
    expect((await report('batch-wise-invoices')).meta.columns.map((x) => x.label)).toContain('Centre');
    expect((await report('batch-wise-invoices', `?batch_id=${B.batchId}`)).meta.columns.map((x) => x.label)).not.toContain('Centre');
  });

  it('4: student quantities, with a column for each configured milestone only', async () => {
    const r = await report('student-quantity-wise-invoices');
    expect(r.meta.columns.map((x) => x.label)).toEqual(['Program', 'Course', 'Batch', 'Centre', 'Annexure', 'Original Qty', 'Approved Qty', 'M1 Qty', 'M2 Qty', 'M3 Qty', 'M4 Qty', 'Invoice Amount (₹)']);
    const b = r.data.find((x) => x.annexure_name === 'Annexure 1')!;
    expect([b.m1_quantity, b.m2_quantity, b.m3_quantity, b.m4_quantity]).toEqual([30, 28, 30, null]);
    expect((await report('student-quantity-wise-invoices', `?batch_id=${B.batchId}`)).meta.columns.filter((x) => /^M\d/.test(x.label))).toHaveLength(3);
  });

  it('6: milestones, each with an invoice amount or an expected amount, never both', async () => {
    const r = await report('milestone-wise-invoices');
    expect(r.meta.total).toBe(7);
    expect(r.data.every((x) => x.invoice_amount === null || x.expected_amount === null)).toBe(true);
    expect(r.meta.totals).toMatchObject({ invoice_amount: '297000.00', expected_amount: '312160.00' });
    const ne = await report('milestone-wise-invoices', '?status=NOT_ELIGIBLE');
    expect(ne.data).toMatchObject([{ milestone: expect.stringMatching(/^M3 – /), invoice_amount: null, expected_amount: null }]);
  });

  it('7, 11, 14: payments received, by month, and every transaction with its reversal', async () => {
    const received = await report('payments-received');
    expect(received.data.map((x) => x.amount)).toEqual(['50000.00', '20000.00']);
    expect(received.meta.totals.amount).toBe('70000.00');
    expect((await report('payments-received', '?from=2027-03-01')).meta.totals.amount).toBe('20000.00');

    const monthly = await report('monthly-collection');
    expect(monthly.data).toEqual([{ month: '2027-02', payments: 1, invoices: 1, received: '50000.00' }, { month: '2027-03', payments: 1, invoices: 1, received: '20000.00' }]);

    const all = await report('payment-transactions');
    expect(all.data.map((x) => `${x.status} ${x.amount} → ${x.new_outstanding}`)).toEqual([
      'ACTIVE 20000.00 → 50000.00',
      'REVERSAL -9000.00 → 70000.00',
      'REVERSED 9000.00 → 61000.00',
      'ACTIVE 50000.00 → 70000.00',
    ]);
    expect(all.meta.totals.amount).toBe('70000.00');
    expect(all.data[1]!.added_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it('8, 10: outstanding, then overdue once the due date has passed', async () => {
    const o = await report('outstanding-payments');
    expect(o.data.map((x) => `${x.outstanding} ${x.status}`).sort()).toEqual(['177000.00 PAYMENT_PENDING', '50000.00 PARTIALLY_PAID']);
    expect((await report('overdue-payments')).data).toEqual([]);
    setToday('2027-03-28');
    try {
      const late = await report('overdue-payments');
      expect(late.data.map((x) => x.days_overdue)).toEqual([10, 10]);
      expect(late.meta.totals.outstanding).toBe('227000.00');
      /* The milestone's status follows its invoice today, before the nightly refresh has run. */
      expect((await report('milestone-wise-invoices', '?status=OVERDUE')).meta.total).toBe(2);
    } finally {
      setToday('2027-03-02');
    }
  });

  it('9: upcoming receivables match the dashboard, and the period can be set', async () => {
    const r = await report('upcoming-receivables');
    const d = (await t.as('management').get('/dashboard/receivables?days=30')).body.data;
    expect(r.meta.totals.expected_payment).toBe(d.totals.expected_payment_amount);
    /* Both invoices due 18 Mar (50,000 + 1,77,000) and the milestones of 31 Mar (90,000 + 60,000 + 1,32,160). */
    expect(r.meta.totals.expected_payment).toBe('509160.00');
    const toMid = await report('upcoming-receivables', '?to=2027-03-20');
    expect(toMid.meta.totals.expected_payment).toBe('227000.00');
    expect(toMid.meta.filters[1]!.value).toBe('02/03/2027 to 20/03/2027');
    expect((await report('upcoming-receivables', '?to=2027-03-20&status=PARTIALLY_PAID')).meta.totals.expected_payment).toBe('50000.00');
    expect((await report('upcoming-receivables', '?to=2027-02-01')).data).toEqual([]);
  });

  it('12: GST by month, type and rate', async () => {
    const r = await report('gst-summary');
    expect(r.data).toEqual([
      { month: '2027-02', supply_type: 'INTER_STATE', gst_rate: '18.00', invoices: 1, taxable_amount: '101694.92', cgst_amount: '0.00', sgst_amount: '0.00', igst_amount: '18305.08', gst_amount: '18305.08', invoice_amount: '120000.00' },
      { month: '2027-02', supply_type: 'INTRA_STATE', gst_rate: '18.00', invoices: 1, taxable_amount: '150000.00', cgst_amount: '13500.00', sgst_amount: '13500.00', igst_amount: '0.00', gst_amount: '27000.00', invoice_amount: '177000.00' },
    ]);
    expect(r.meta.totals).toMatchObject({ gst_amount: '45305.08', cgst_amount: '13500.00', igst_amount: '18305.08' });
  });

  it('13, 15, 16: quantity changes, POs (a cancelled one is not added up) and Not Eligible milestones', async () => {
    const q = await report('quantity-modifications');
    expect(q.data).toMatchObject([{ previous_quantity: 30, new_quantity: 28, previous_total: '141600.00', new_total: '132160.00', difference: '-9440.00', above_limit: 'No', changed_by: 'Test user' }]);

    const po = await report('po-generation');
    expect(po.data.map((x) => x.status).sort()).toEqual(['CANCELLED', 'ISSUED']);
    expect(po.meta.totals.total_amount).toBe('354000.00');
    expect((await report('po-generation', '?status=CANCELLED')).data[0]).toMatchObject({ cancel_reason: 'Wrong template' });

    const n = await report('not-eligible-milestones');
    expect(n.data).toMatchObject([{ reason: 'Placement below 75% in the stipulated period', marked_by: 'Test admin' }]);
  });

  it('searches the text columns and pages, with totals of every row', async () => {
    const all = await report('payment-transactions', '?limit=1&page=2');
    expect(all.data).toHaveLength(1);
    expect(all.meta).toMatchObject({ total: 4, totals: { amount: '70000.00' } });
    const found = await report('payment-transactions', '?search=another%20INVOICE');
    expect(found.data.map((x) => x.status)).toEqual(['REVERSAL']);
    expect(found.meta.totals.amount).toBe('-9000.00');
  });
});

describe('export', () => {
  it('every report exports to Excel and PDF, empty ones too', async () => {
    const keys = (await t.as('management').get('/reports')).body.data.map((r: { key: string }) => r.key) as string[];
    for (const key of keys)
      for (const range of ['', '&from=2020-01-01&to=2020-01-31']) {
        const x = await binary(t.as('management').get(`/reports/${key}/export?format=xlsx${range}`));
        expect(x.status, key).toBe(200);
        expect(x.headers['content-disposition']).toContain(`${key}-2027-03-02.xlsx`);
        const sheet = await sheetOf(x.body as Buffer);
        expect(sheet.getCell('A1').value).toMatch(/Report$/);
        const p = await binary(t.as('management').get(`/reports/${key}/export?format=pdf${range}`));
        expect(p.status, key).toBe(200);
        expect((p.body as Buffer).subarray(0, 5).toString(), key).toBe('%PDF-');
      }
  }, 60_000);

  it('Excel has the rows and totals of the screen, as numbers and dates; text stays text', async () => {
    const x = await binary(t.as('management').get('/reports/payments-received/export?format=xlsx'));
    const sheet = await sheetOf(x.body as Buffer);
    const lines: ExcelJS.Row[] = [];
    sheet.eachRow((row) => lines.push(row));
    const at = lines.findIndex((r) => r.getCell(1).value === 'Payment Date');
    const [first, second, total] = [lines[at + 1]!, lines[at + 2]!, lines[at + 3]!];
    expect(first.getCell(1).value).toEqual(new Date('2027-02-16T00:00:00Z'));
    const received = (lines[at]!.values as unknown[]).indexOf('Received (₹)');
    expect([first.getCell(received).value, second.getCell(received).value, total.getCell(received).value]).toEqual([50000, 20000, 70000]);
    expect(total.getCell(1).value).toBe('TOTAL');
    /* A reference that looks like a formula is written as text. */
    const reference = first.getCell(received - 1);
    expect(reference.value).toBe('=HYPERLINK("x")');
    expect(reference.type).toBe(ExcelJS.ValueType.String);
  });

  it('keeps paise exactly up to the largest amount the database holds', async () => {
    const column = { key: 'a', label: 'Amount (₹)', type: 'money' as const, total: true };
    const sheet = await sheetOf(
      await renderReportWorkbook({ key: 'x', title: 'Test Report', columns: [{ key: 'n', label: 'Name', type: 'text' }, column], rows: [{ n: 'max', a: '999999999999.99' }], totals: { a: '999999999999.99' }, filters: [], notes: [] }),
    );
    const values: unknown[] = [];
    sheet.eachRow((r) => values.push(r.getCell(2).value));
    expect(values.filter((v) => typeof v === 'number').map((v) => (v as number).toFixed(2))).toEqual(['999999999999.99', '999999999999.99']);
  });

  it('a PDF never breaks an amount over two lines: it is printed smaller', () => {
    const { doc } = openDoc({ title: 'x' });
    expect(fitSize(doc, '1,68,000.00', 60, 'R', 8)).toBe(8);
    const size = fitSize(doc, '99,99,99,99,999.99', 45, 'B', 8);
    expect(size).toBeLessThan(8);
    expect(doc.font('B').fontSize(size).widthOfString('99,99,99,99,999.99')).toBeLessThanOrEqual(45.001);
  });

  it('a PDF never breaks a date or a word of a heading either: the wide columns give way', () => {
    const { doc } = openDoc({ title: 'x', layout: 'landscape' });
    const text = { label: 'Program', weight: 60 };
    const day = { label: 'Due Date', weight: 1, whole: true };
    const [a, b] = columnWidths(doc, [text, day], [['Any', '19/12/2026']], 8, 300);
    expect(b! - 8).toBeGreaterThanOrEqual(doc.font('R').fontSize(8).widthOfString('19/12/2026'));
    expect(a! + b!).toBeCloseTo(300, 6);
    /* Wide enough already: as the weights say. */
    expect(columnWidths(doc, [text, { ...day, weight: 60 }], [['Any', '19/12/2026']], 8, 300)).toEqual([150, 150]);
  });

  it('refuses a report above the limit of the format, and says what to do', async () => {
    const limit = EXPORT_LIMIT as { pdf: number };
    const was = limit.pdf;
    limit.pdf = 3;
    try {
      const r = await t.as('management').get('/reports/payment-transactions/export?format=pdf');
      expect(r.status).toBe(422);
      expect(r.body.error.details[0].message).toMatch(/has 4 rows; a PDF takes at most 3\. Narrow the filters or export to Excel/);
      expect((await t.as('management').get('/reports/payment-transactions/export?format=xlsx')).status).toBe(200);
    } finally {
      limit.pdf = was;
    }
  });
});
