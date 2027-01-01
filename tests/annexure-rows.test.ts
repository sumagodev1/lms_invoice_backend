import JSZip from 'jszip';
import { beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { readAnnexureTable } from '../src/word/annexure-table';
import { annexureId, approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, milestonesOf, type TestContext } from './helpers/app';

/*
 * The table of an Annexure from its Word file, with payment terms for each row (OPEN_QUESTIONS Q-80). The files are made here in the
 * form of the real ones (a table for each page, group headings over the whole width); courses and rates are made up.
 */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const cell = (text: string, span = 1) => `<w:tc><w:tcPr>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ''}</w:tcPr><w:p w:rsidR="00"><w:r><w:t xml:space="preserve">${esc(text)}</w:t></w:r></w:p></w:tc>`;
const table = (rows: string[][], widths = [550, 4300, 6200, 1150, 2300]) =>
  `<w:tbl><w:tblPr/><w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>${rows.map((r) => `<w:tr>${r.map((c) => cell(c, r.length === 1 ? widths.length : 1)).join('')}</w:tr>`).join('')}</w:tbl>`;
async function word(...parts: string[]): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${parts.join('<w:p/>')}</w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}
const HEAD = ['Sr.', 'Training Programme', 'Eligibility', 'Duration', 'Rate quoted'];
const ONE = [HEAD, ['Group A – Test courses'], ['1', 'Made-up Course & Lab', 'Anyone', '3 Months', '11'], ['2', 'Second Course', 'Anyone', 'One Month', '22']];
const TWO = [['3', 'Third Course', 'Diploma', '5 Days', '33'], ['Group B – Others'], ['4', 'Fourth Course', 'Diploma', '4 Months', 'Not Quoted']];

let t: TestContext;
let annexure: string;
beforeAll(async () => {
  t = await createTestContext();
  annexure = await annexureId(t.db, 'ANNEXURE_1');
});

interface Row { id: string; kind: string; sr_no: string | null; programme: string | null; duration: string | null; cells: string[]; terms: { set_id: string; version: number; items: { code: string; percentage: string }[] } | null }
const upload = (file: Buffer, who: 'super' | 'management' = 'super') => t.as(who).post(`/annexure-types/${annexure}/table`).attach('file', file, 'Annexure – A.docx');
const table_ = async () => (await t.as('management').get(`/annexure-types/${annexure}/rows`)).body.data as { table: { file_name: string; columns: { label: string; width: number }[] } | null; rows: Row[] };
const row = async (sr: string) => (await table_()).rows.find((r) => r.sr_no === sr)!;
const pay = (n: number, name: string, percentage: string, eligibility_type: string, date_method: string, over: object = {}) => ({ sequence: n, code: `M${n}`, name, percentage, eligibility_type, eligibility_condition: name, date_method, ...over });
/* Those of the request: 30 / 40 / 30. Annexure 1 itself allows no mid-course milestone. */
const TERMS = [pay(1, 'Commencement of the course', '30', 'COMMENCEMENT', 'START_DATE'), pay(2, 'Middle of the course', '40', 'MID_COURSE', 'PERCENT_OF_DURATION', { date_value: '50' }), pay(3, 'Completion of the batch', '30', 'COMPLETION', 'END_DATE')];
const save = (id: string, items: object[], who: 'super' | 'user' = 'super') => t.as(who).put(`/annexure-rows/${id}/payment-terms`, { items });

describe('the rate of a row', () => {
  it('can be corrected with a log of the old and new one; nothing else of the row can', async () => {
    const other = await annexureId(t.db, 'ANNEXURE_2');
    const at = async () => (await t.as('super').get(`/annexure-types/${other}/rows`)).body.data as { table: { columns: { rate: boolean }[] }; rows: Row[] };
    await t.as('super').post(`/annexure-types/${other}/table`).attach('file', await word(table(ONE)), 'C.docx');
    const first = await at();
    expect(first.table.columns.map((c) => c.rate)).toEqual([false, false, false, false, true]);
    const r = first.rows[1]!;
    const put = (column: number, value: string, who: 'super' | 'management' = 'super') => t.as(who).put(`/annexure-rows/${r.id}/rates`, { rates: [{ column, value }] });
    expect((await put(4, '1,40,000.00', 'management')).status).toBe(403);
    expect((await put(1, 'Another name')).status).toBe(422);
    for (const wrong of ['', '12a', '1.234', '-5']) expect((await put(4, wrong)).status, wrong).toBe(422);
    const ok = await put(4, '1,40,000.00');
    expect([ok.status, ok.body.data.cells]).toEqual([200, ['1', 'Made-up Course & Lab', 'Anyone', '3 Months', '1,40,000.00']]);
    expect((await put(4, '1,40,000.00')).status).toBe(409);
    expect((await put(4, 'Not Quoted')).status).toBe(200);
    expect((await at()).rows[2]!.cells[4]).toBe('22');
    const log = (await t.as('super').get(`/audit-logs?entity=annexure_row&record_id=${r.id}`)).body.data as object[];
    expect(log).toHaveLength(2);
    expect(log[1]).toMatchObject({ action: 'annexure_row.rate', before: { 'Rate quoted': '11' }, after: { sr_no: '1', 'Rate quoted': '1,40,000.00' } });
    expect(log[0]).toMatchObject({ before: { 'Rate quoted': '1,40,000.00' }, after: { 'Rate quoted': 'Not Quoted' } });
  });
});

describe('the Word file of an Annexure', () => {
  it('is read with its headings, widths, groups and rows, over all its pages', async () => {
    const r = await readAnnexureTable(await word(table([['Name', 'Value']], [1, 2]), table(ONE), table(TWO), table([['Total', '', '', '', '9']])));
    expect(r.columns).toEqual(HEAD.map((label, n) => ({ label, width: [550, 4300, 6200, 1150, 2300][n] })));
    expect(r.rows.map((x) => [x.kind, x.sr_no, x.programme, x.duration])).toEqual([
      ['HEADING', null, null, null], ['COURSE', '1', 'Made-up Course & Lab', '3 Months'], ['COURSE', '2', 'Second Course', 'One Month'], ['COURSE', '3', 'Third Course', '5 Days'], ['HEADING', null, null, null], ['COURSE', '4', 'Fourth Course', '4 Months'],
    ]);
    expect(r.rows[0]!.cells).toEqual(['Group A – Test courses', '', '', '', '']);
    expect(r.rows[1]!.cells).toEqual(['1', 'Made-up Course & Lab', 'Anyone', '3 Months', '11']);
  });

  it('is refused when it is no Word file or has no such table', async () => {
    const no = await upload(Buffer.from('%PDF-1.4 not a Word file'));
    expect([no.status, no.body.message]).toEqual([422, expect.stringMatching(/not a Word file/)]);
    const none = await upload(await word(table([['Name', 'Value'], ['a', 'b']], [1, 2])));
    expect([none.status, none.body.message]).toEqual([422, expect.stringMatching(/No Annexure table was found/)]);
    expect((await upload(await word(table(ONE)), 'management')).status).toBe(403);
    expect(await table_()).toEqual({ table: null, rows: [] });
  });
});

describe('the payment terms of a row', () => {
  it('are set for each row on its own, and must be 100% together', async () => {
    const r = await upload(await word(table(ONE), table(TWO)));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.message).toBe('The Annexure table is taken over: 4 rows.');
    expect((await table_()).table).toMatchObject({ file_name: 'Annexure – A.docx' });
    const one = await row('1');
    const short = await save(one.id, TERMS.slice(0, 2));
    expect(short.status).toBe(422);
    expect(JSON.stringify(short.body)).toMatch(/add up to 70\.00%/);
    expect((await save(one.id, TERMS, 'user')).status).toBe(403);
    expect((await save((await table_()).rows[0]!.id, TERMS)).status).toBe(404);
    expect((await save(one.id, TERMS)).body.message).toBe('Payment terms of Sr. No. 1 saved.');
    expect((await row('1')).terms).toMatchObject({ version: 1, items: [{ code: 'M1', percentage: '30.00' }, { code: 'M2', percentage: '40.00' }, { code: 'M3', percentage: '30.00' }] });
    expect((await row('2')).terms).toBeNull();
  });

  it('can be anything: training days, the invoice before, placement, a fixed date, in any order', async () => {
    const two = await row('2');
    const r = await save(two.id, [
      pay(1, 'Placement of the students', '25', 'PLACEMENT', 'END_DATE', { placement_threshold: '60' }),
      pay(2, 'completion of 15 training days', '25', 'CUSTOM', 'DAYS_FROM_START', { date_value: '15' }),
      pay(3, 'Assessment', '20', 'ASSESSMENT', 'DAYS_AFTER_PREVIOUS', { date_value: '10' }),
      pay(4, 'approval of the report', '30', 'CUSTOM', 'FIXED_DATE', { fixed_date: '2027-03-01' }),
    ]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it('are not among the configurations of the Annexure, nor changed there', async () => {
    const { set_id } = (await row('1')).terms!;
    expect(JSON.stringify((await t.as('super').get(`/milestone-configs?annexure_type_id=${annexure}`)).body.data)).not.toContain(set_id);
    expect((await t.as('super').post(`/milestone-configs/${set_id}/new-version`)).status).toBe(409);
    expect((await t.as('super').post(`/milestone-configs/${set_id}/deactivate`, { reason: 'Not this way' })).status).toBe(409);
    /* The rules of the Annexure can still be saved: they are not for its rows. */
    const a = ((await t.as('super').get('/annexure-types')).body.data as { id: string; rules: object; active_milestone_sets: number }[]).find((x) => x.id === annexure)!;
    expect(a.active_milestone_sets).toBe(1);
    expect((await t.as('super').patch(`/annexure-types/${annexure}`, { rules: a.rules })).status).toBe(200);
  });

  it('stay with their row when the file is uploaded again, also after a file without it', async () => {
    const before = await row('1');
    const without = await upload(await word(table([HEAD, ONE[3]!])));
    expect(without.body.data.gone).toEqual(['1. Made-up Course & Lab']);
    expect((await save(before.id, TERMS)).status).toBe(404);
    await upload(await word(table([ONE[0]!, ONE[1]!, ['1', 'Made-up Course & Lab', 'Anyone', '4 Months', '12'], ONE[3]!]), table(TWO)));
    const after = await row('1');
    expect(after).toMatchObject({ id: before.id, duration: '4 Months', terms: { set_id: before.terms!.set_id } });
    await upload(await word(table(ONE), table(TWO)));
  });
});

describe('a batch that follows a row', () => {
  const company = async () => {
    const bank = { bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch' };
    await t.as('super').put('/company', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A', ...bank });
    await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5' });
  };
  const shares = async (id: string) => (await milestonesOf(t, id)).map((m) => `${m.code} ${Number(m.percentage)} ${m.expected_date}`);
  const changes = (id: string, body: object) => t.as('super').post(`/batches/${id}/revise-terms`, { reason: 'Another row', ...body });
  let batch: string;

  it('is configured to it by its batch id, and gets its payment terms and its place on the invoice', async () => {
    await company();
    const ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    batch = await makeBatch(t, ids, 'ANNEXURE_1', { start_date: '2027-01-01', end_date: '2027-03-31' });
    await t.db.query("UPDATE batches SET source = 'API', external_id = 'x-43', external_code = 'IPP-T-0043', external_started_at = now() WHERE id = $1", [batch]);
    const other = await annexureId(t.db, 'ANNEXURE_2');
    const one = await row('1');
    expect((await t.as('super').post(`/lobby/${batch}/configure`, { annexure_type_id: other, annexure_row_id: one.id })).status).toBe(422);
    const r = await t.as('super').post(`/lobby/${batch}/configure`, { annexure_type_id: annexure, annexure_row_id: one.id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    await t.as('super').post(`/batches/${batch}/approve`);
    expect(await shares(batch)).toEqual(['M1 30 2027-01-01', 'M2 40 2027-02-15', 'M3 30 2027-03-31']);
    const listed = ((await t.as('super').get('/lobby?state=CONFIGURED')).body.data as { id: string; configured: object }[]).find((b) => b.id === batch)!;
    expect(listed.configured).toMatchObject({ annexure_row: { sr_no: '1', programme: 'Made-up Course & Lab' } });

    setToday('2027-02-20');
    const second = (await milestonesOf(t, batch))[1]!;
    const issued = await t.as('super').post(`/batch-milestones/${second.id}/invoices`);
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const { content } = (await t.as('super').get(`/invoices/${issued.body.data.id}`)).body.data;
    expect(content.programme).toMatch(/\(Annexure-I, Sr\. No\. 1\) – Three Months$/);
    expect(content.line.percentage).toBe('40.00');
    setToday('2026-12-18');
  });

  it('keeps the terms it started with when those of the row change, until it is changed on purpose', async () => {
    const id = (await approvedBatch(t, 'ANNEXURE_1')).batchId;
    const general = await shares(id);
    const [one, two, three] = [await row('1'), await row('2'), await row('3')];
    expect((await changes(id, { annexure_row_id: one.id })).status).toBe(200);
    expect((await shares(id)).map((s) => s.split(' ')[1])).toEqual(['30', '40', '30']);
    await save(one.id, [pay(1, 'Commencement', '50', 'COMMENCEMENT', 'START_DATE'), pay(2, 'Completion', '50', 'COMPLETION', 'END_DATE')]);
    expect((await row('1')).terms!.version).toBe(2);
    expect(await shares(id)).toHaveLength(3);
    /* Another fee alone leaves its payment terms; the newest only when asked for. */
    const fee = { fee_per_student: '7000', fee_includes_gst: false, tax_treatment: 'TAXABLE', gst_rate: '18' };
    const changed = await changes(id, { fee });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data.snapshot.terms).toMatchObject({ financial: { fee_per_student: '7000.00' }, milestone_set: { version: 1 }, annexure_row: { sr_no: '1' } });
    expect(changed.body.data.newest_terms).toMatchObject({ milestone_set: { version: 2 }, milestones: [{ percentage: '50.00' }, { percentage: '50.00' }] });
    expect((await shares(id)).map((s) => s.split(' ')[1])).toEqual(['30', '40', '30']);
    expect((await changes(id, {})).status).toBe(409);
    const newest = await changes(id, { newest_terms: true });
    expect(newest.status).toBe(200);
    expect(newest.body.data.newest_terms).toBeNull();
    expect(await shares(id)).toEqual(['M1 50 2027-01-01', 'M2 50 2027-03-31']);
    expect((await changes(id, { annexure_row_id: two.id })).status).toBe(200);
    expect(await shares(id)).toEqual(['M1 25 2027-03-31', 'M2 25 2027-01-16', 'M3 20 2027-01-26', 'M4 30 2027-03-01']);
    /* A row without its own follows the whole Annexure, as without a row. */
    expect((await changes(id, { annexure_row_id: three.id })).status).toBe(200);
    expect(await shares(id)).toEqual(general);
    expect((await t.as('super').get(`/batches/${id}`)).body.data).toMatchObject({ annexure_row_id: three.id, snapshot: { terms: { annexure_row: { sr_no: '3' } } } });
    expect((await changes(id, { annexure_row_id: null })).status).toBe(200);
    const log = (await t.as('super').get(`/batches/${id}/history`)).body.data as { action: string; after: Record<string, unknown> }[];
    expect(log.filter((h) => h.action === 'batch.terms_revision').map((h) => h.after.annexure_row)).toContain('Sr. No. 2, Second Course');
  });

  it('of an approved batch without a fee is chosen before the fee, and its terms apply when it starts', async () => {
    const ids = await makeCourse(t);
    const id = await makeBatch(t, ids, 'ANNEXURE_1');
    await t.as('super').post(`/batches/${id}/approve`);
    const one = await row('1');
    const choose = (annexure_type_id: string) => t.as('super').post(`/lobby/${id}/configure`).send({ annexure_type_id, annexure_row_id: one.id });
    expect((await choose(await annexureId(t.db, 'ANNEXURE_2'))).status).toBe(422);
    const r = await choose(annexure);
    expect([r.status, r.body.data.started]).toEqual([200, false]);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    await t.as('super').get('/lobby');
    expect((await t.as('super').get(`/batches/${id}`)).body.data.snapshot.terms.annexure_row).toMatchObject({ sr_no: '1' });
    expect(await shares(id)).toHaveLength(one.terms!.items.length);
    expect((await choose(annexure)).status).toBe(409);
  });

  it('chooses its row anew under another Annexure', async () => {
    const ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2');
    const id = await makeBatch(t, ids, 'ANNEXURE_1');
    await t.as('super').post(`/batches/${id}/approve`);
    await changes(id, { annexure_row_id: (await row('1')).id });
    expect((await changes(id, { annexure_type_id: await annexureId(t.db, 'ANNEXURE_2') })).status).toBe(200);
    const b = (await t.as('super').get(`/batches/${id}`)).body.data;
    expect(b.annexure_row_id).toBeNull();
    expect(b.snapshot.terms.annexure_row).toBeUndefined();
  });

  it('a row can go back to the terms of the whole Annexure', async () => {
    const two = await row('2');
    expect((await t.as('super').delete(`/annexure-rows/${two.id}/payment-terms`)).status).toBe(200);
    expect((await row('2')).terms).toBeNull();
    expect((await t.as('super').delete(`/annexure-rows/${two.id}/payment-terms`)).status).toBe(409);
    expect((await save(two.id, TERMS)).body.data.terms.version).toBe(2);
  });
});
