import JSZip from 'jszip';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { approvedBatch, createTestContext, type TestContext } from './helpers/app';

/* The number and date typed before an invoice is issued (OPEN_QUESTIONS Q-77), and the invoice as a Word file. */
let t: TestContext;
const COMPANY = {
  name: 'Test & Sons <Pvt> Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A',
  bank_name: 'Test Bank', bank_account_name: 'Test', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch',
};
const CLIENT = { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5', engagement_order: 'TEST/WO/01' };

beforeAll(async () => {
  t = await createTestContext();
  expect((await t.as('super').put('/company', COMPANY)).status).toBe(200);
  expect((await t.as('super').post('/clients', CLIENT)).status).toBe(201);
  setToday('2027-01-10');
});
afterAll(() => setToday('2026-12-18'));

const first = async () => {
  const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { engagement_order: 'TEST/WO/01', client_po_number: 'PO-1', client_po_date: '2026-12-02' });
  const m = (await t.as('super').get(`/batches/${batchId}`)).body.data.milestones[0] as { id: string; expected_date: string };
  return m;
};
const next = async (id: string, date?: string) => (await t.as('super').get(`/batch-milestones/${id}/next-invoice${date ? `?date=${date}` : ''}`)).body.data as { invoice_number: string; earliest: string; latest: string };
const generate = (id: string, body: object = {}) => t.as('super').post(`/batch-milestones/${id}/invoices`, body);

describe('the number and date of an invoice', () => {
  it('are proposed without counting; what is typed is printed, stored and logged, and the due date follows', async () => {
    const m = await first();
    const p = await next(m.id);
    expect(p).toMatchObject({ earliest: m.expected_date, latest: '2027-01-10' });
    expect((await next(m.id)).invoice_number).toBe(p.invoice_number);
    const r = await generate(m.id, { invoice_number: 'TEST/2027/77', invoice_date: m.expected_date });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const inv = r.body.data;
    expect(inv).toMatchObject({ invoice_number: 'TEST/2027/77', invoice_date: m.expected_date });
    expect(inv.content).toMatchObject({ invoice_number: 'TEST/2027/77', invoice_date: m.expected_date, due_date: inv.due_date });
    expect((Date.parse(inv.due_date) - Date.parse(inv.invoice_date)) / 86_400_000).toBe(Number((await t.as('super').get('/settings')).body.data.payment_terms_days));
    const log = await t.db.query<{ after: object }>("SELECT after FROM audit_logs WHERE action = 'invoice.generate' AND record_id = $1", [inv.id]);
    expect(log.rows[0]!.after).toMatchObject({ invoice_number: 'TEST/2027/77', number_typed: true, invoice_date: m.expected_date });
    /* The counter did not move. */
    expect((await next((await first()).id)).invoice_number).toBe(p.invoice_number);
  });

  it('refuses a number in use (in any case, also cancelled), one GST does not allow, and a date outside its days; nothing is kept', async () => {
    const m = await first();
    const before = (await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM invoices')).rows[0]!.n;
    const day = (n: number, from: string) => new Date(Date.parse(from) + n * 86_400_000).toISOString().slice(0, 10);
    const id = (await t.db.query<{ id: string }>("SELECT id FROM invoices WHERE invoice_number = 'TEST/2027/77'")).rows[0]!.id;
    expect((await t.as('super').post(`/invoices/${id}/cancel`, { reason: 'Made by mistake' })).status).toBe(200);
    for (const [body, said] of [
      [{ invoice_number: 'test/2027/77' }, 'already the number of another invoice'],
      [{ invoice_number: 'TEST/2027/7777777' }, 'At most 16 characters'],
      [{ invoice_number: 'TEST_1' }, 'letters, digits'],
      [{ invoice_date: '2027-01-11' }, 'cannot be after today'],
      [{ invoice_date: day(-1, m.expected_date) }, 'the day this milestone was reached'],
    ] as const) {
      const r = await generate(m.id, body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(JSON.stringify(r.body)).toContain(said);
    }
    expect((await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM invoices')).rows[0]!.n).toBe(before);
  });

  it('the automatic number passes over one that was typed', async () => {
    const [a, b] = [await first(), await first()];
    const p = (await next(a.id)).invoice_number;
    expect((await generate(a.id, { invoice_number: p.toLowerCase() })).status).toBe(201);
    const proposed = (await next(b.id)).invoice_number;
    expect(proposed).not.toBe(p);
    expect((await generate(b.id)).body.data.invoice_number).toBe(proposed);
  });
});

describe('the invoice as a Word file', () => {
  const file = async (id: string, query: string, role = 'super') => t.as(role as 'super').get(`/invoices/${id}/download${query}`).buffer(true).parse((res, done) => {
    const parts: Buffer[] = [];
    res.on('data', (c: Buffer) => parts.push(c)).on('end', () => done(null, Buffer.concat(parts)));
  });

  it('says what the PDF says, is named after the number, is logged, and leaves the issued invoice as it is', async () => {
    const inv = (await generate((await first()).id)).body.data;
    const pdf = (await file(inv.id, '')).body as Buffer;
    const r = await file(inv.id, '?format=docx');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    expect(r.headers['content-disposition']).toContain(`${inv.invoice_number.replace(/\//g, '-')}.docx`);
    const zip = await JSZip.loadAsync(r.body as Buffer);
    const xml = await zip.file('word/document.xml')!.async('string');
    const c = inv.content;
    for (const v of [inv.invoice_number, 'TEST/WO/01', 'PO-1 dated 02/12/2026', 'Test &amp; Sons &lt;Pvt&gt; Ltd', '27BBBBB1111B1Z5', 'TEST0000001', c.amount_in_words, 'Total Invoice Value (incl. GST)', 'CGST @ 9%'])
      expect(xml, v).toContain(v);
    expect(xml).not.toContain('Sons <');
    expect(((await file(inv.id, '')).body as Buffer).equals(pdf)).toBe(true);
    const log = await t.db.query<{ after: object }>("SELECT after FROM audit_logs WHERE action = 'invoice.download' AND record_id = $1 ORDER BY id", [inv.id]);
    expect(log.rows.map((x) => x.after)).toContainEqual({ invoice_number: inv.invoice_number, format: 'Word' });
    expect((await file(inv.id, '?format=odt')).status).toBe(422);
  });
});
