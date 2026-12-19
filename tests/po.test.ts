import { createHash } from 'node:crypto';
import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one } from '../src/db/database';
import { financialYear, formatProblem, numberScope, renderNumber } from '../src/domain/numbering';
import { setToday } from '../src/lib/dates';
import { amountInWords, inr, invoiceAmountInWords } from '../src/lib/format';
import { approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, type TestContext } from './helpers/app';

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
afterAll(() => setToday('2026-12-18'));

/* A 1×1 PNG, for the logo. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const content = (over: Record<string, unknown> = {}) => ({
  company_name: 'Test Company Pvt Ltd',
  company_address: '1 Test Road, Pune, Maharashtra 411001',
  company_gstin: '27AAAAA0000A1Z5',
  number_format: 'SARTHI/PO/{FY}/{SEQ:4}',
  terms_and_conditions: '1. Test term one.\n2. Test term two.',
  signatory_name: 'Test Signatory',
  signatory_designation: 'Director',
  footer_text: 'Test footer',
  ...over,
});

async function activeTemplate(code: string, over: Record<string, unknown> = {}, scope: Record<string, unknown> = {}) {
  const r = await t.as('super').post('/po-templates', { code, name: `Template ${code}`, ...scope, content: content(over) });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  const versionId = r.body.data.versions[0].id as string;
  const a = await t.as('super').post(`/po-template-versions/${versionId}/activate`, {});
  if (a.status !== 200) throw new Error(JSON.stringify(a.body));
  return { templateId: r.body.data.id as string, versionId };
}

describe('numbers and amounts', () => {
  it('numbers by Indian financial year with a padded counter', () => {
    expect(financialYear('2026-12-18')).toBe('2026-27');
    expect(financialYear('2027-03-31')).toBe('2026-27');
    expect(financialYear('2027-04-01')).toBe('2027-28');
    expect(renderNumber('SARTHI/PO/{FY}/{SEQ:4}', '2026-12-18', 7)).toBe('SARTHI/PO/2026-27/0007');
    expect(renderNumber('PO-{YYYY}{MM}-{SEQ}', '2026-12-18', 12)).toBe('PO-202612-12');
    expect(numberScope('SARTHI/PO/{FY}/{SEQ:4}', '2026-12-18')).toBe('SARTHI/PO/2026-27/{SEQ}');
    expect(formatProblem('SARTHI/PO/{FY}/{SEQ:4}')).toBeNull();
    expect(formatProblem('PO/{FY}')).toMatch(/counter/);
    expect(formatProblem('PO/{SEQ}/{SEQ}')).toMatch(/exactly once/);
    expect(formatProblem('PO {SEQ}')).toMatch(/Use only/);
  });

  it('writes amounts the Indian way, in figures and in words', () => {
    expect(inr('168000')).toBe('1,68,000.00');
    expect(inr('12345678.9', true)).toBe('₹ 1,23,45,678.90');
    expect(inr('999.5')).toBe('999.50');
    expect(amountInWords('168000.00')).toBe('Rupees One Lakh Sixty Eight Thousand Only');
    expect(amountInWords('354000')).toBe('Rupees Three Lakh Fifty Four Thousand Only');
    expect(amountInWords('10000000.50')).toBe('Rupees One Crore and Fifty Paise Only');
    expect(invoiceAmountInWords('108363.33')).toBe('One Lakh Eight Thousand Three Hundred Sixty Three Rupees and Thirty Three Paise Only');
    expect(amountInWords('1999.99')).toBe('Rupees One Thousand Nine Hundred Ninety Nine and Ninety Nine Paise Only');
  });
});

describe('PO templates', () => {
  it('validates the content and keeps template management to its permission', async () => {
    const bad = await t.as('super').post('/po-templates', {
      code: 'BAD',
      name: 'Bad',
      content: content({ number_format: 'PO/{FY}', company_gstin: 'NOT-A-GSTIN', batch_fields: ['PROGRAM', 'PROGRAM'] }),
    });
    expect(bad.status).toBe(422);
    const fields = bad.body.error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['body.content.company_gstin', 'body.content.batch_fields']));
    const format = await t.as('super').post('/po-templates', { code: 'BAD', name: 'Bad', content: content({ number_format: 'PO/{FY}' }) });
    expect(format.status).toBe(422);
    expect(format.body.error.details[0].field).toBe('body.content.number_format');
    expect((await t.as('user').post('/po-templates', { code: 'X1', name: 'X', content: content() })).status).toBe(403);
    expect((await t.as('management').get('/po-templates')).status).toBe(200);
  });

  it('a draft cannot be used; an active version cannot be edited; the preview works', async () => {
    const b = await approvedBatch(t, 'ANNEXURE_1');
    const none = await t.as('user').post(`/batches/${b.batchId}/purchase-orders`);
    expect(none.status).toBe(409);
    expect(none.body.message).toMatch(/No active PO template/);

    const r = await t.as('super').post('/po-templates', { code: 'DRAFTONLY', name: 'Draft only', content: content() });
    expect(r.status).toBe(201);
    const versionId = r.body.data.versions[0].id;
    expect(r.body.data.versions[0].status).toBe('DRAFT');
    expect((await t.as('user').post(`/batches/${b.batchId}/purchase-orders`)).status).toBe(409);

    const logo = await t.as('super').post(`/po-template-versions/${versionId}/logo`).attach('file', PNG, 'logo.png');
    expect(logo.status).toBe(200);
    expect(logo.body.data.logo_document_id).toBeTruthy();
    const fake = await t.as('super').post(`/po-template-versions/${versionId}/logo`).attach('file', Buffer.from('not an image'), 'logo.png');
    expect(fake.status).toBe(422);

    const preview = await binary(t.as('management').get(`/po-template-versions/${versionId}/preview`));
    expect(preview.status).toBe(200);
    expect(preview.headers['content-type']).toBe('application/pdf');
    expect((preview.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');
    const withBatch = await binary(t.as('super').get(`/po-template-versions/${versionId}/preview?batch_id=${b.batchId}`));
    expect(withBatch.status).toBe(200);
    expect(await one("SELECT 1 FROM number_sequences WHERE series = 'PO'", [], t.db)).toBeNull();

    expect((await t.as('management').post(`/po-template-versions/${versionId}/activate`, {})).status).toBe(403);
    expect((await t.as('super').post(`/po-template-versions/${versionId}/activate`, {})).status).toBe(200);
    const edit = await t.as('super').put(`/po-template-versions/${versionId}`, content({ company_name: 'Changed' }));
    expect(edit.status).toBe(409);
    const off = await t.as('super').post(`/po-template-versions/${versionId}/deactivate`, { reason: 'Test: not the real template' });
    expect(off.body.data.status).toBe('INACTIVE');
  });
});

describe('PO generation', () => {
  let a1: Awaited<ReturnType<typeof approvedBatch>>;
  let global: { templateId: string; versionId: string };
  let firstPo: { id: string; po_number: string };
  let firstSha: string;

  it('generates the PO of an approved batch with the active template: number, values, PDF', async () => {
    global = await activeTemplate('GLOBAL');
    a1 = await approvedBatch(t, 'ANNEXURE_1');
    expect((await t.as('payment').post(`/batches/${a1.batchId}/purchase-orders`)).status).toBe(403);
    const applicable = await t.as('user').get(`/po-templates/applicable?batch_id=${a1.batchId}`);
    expect(applicable.body.data.id).toBe(global.versionId);

    const r = await t.as('user').post(`/batches/${a1.batchId}/purchase-orders`);
    expect(r.status).toBe(201);
    firstPo = r.body.data;
    expect(r.body.data).toMatchObject({
      po_number: 'SARTHI/PO/2026-27/0001',
      po_date: '2026-12-18',
      status: 'ISSUED',
      template_id: global.templateId,
      template_version_id: global.versionId,
      template_version: 1,
      quantity: 30,
      taxable_amount: '300000.00',
      gst_amount: '54000.00',
      total_amount: '354000.00',
    });
    const c = r.body.data.content;
    expect(c.amounts.in_words).toBe('Rupees Three Lakh Fifty Four Thousand Only');
    expect(c.template.company.name).toBe('Test Company Pvt Ltd');
    expect(c.milestones.map((m: { code: string; total: string }) => [m.code, m.total])).toEqual([
      ['M1', '177000.00'],
      ['M2', '141600.00'],
      ['M3', '35400.00'],
    ]);

    const again = await t.as('user').post(`/batches/${a1.batchId}/purchase-orders`);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('DUPLICATE');

    const file = await binary(t.as('user').get(`/purchase-orders/${firstPo.id}/download`));
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toBe('application/pdf');
    const stored = (await one<{ sha256: string }>('SELECT d.sha256 FROM documents d JOIN purchase_orders p ON p.document_id = d.id WHERE p.id = $1', [firstPo.id], t.db))!;
    firstSha = sha(file.body as Buffer);
    expect(firstSha).toBe(stored.sha256);
  });

  it('takes the GST out of an inclusive rate (Annexure 2) and numbers on', async () => {
    const a2 = await approvedBatch(t, 'ANNEXURE_2');
    const r = await t.as('user').post(`/batches/${a2.batchId}/purchase-orders`);
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ po_number: 'SARTHI/PO/2026-27/0002', taxable_amount: '254237.29', gst_amount: '45762.71', total_amount: '300000.00' });
    expect(r.body.data.content.milestones.map((m: { total: string }) => m.total)).toEqual(['120000.00', '90000.00', '60000.00', '30000.00']);
  });

  it('refuses a draft or cancelled batch', async () => {
    const ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    const draft = await makeBatch(t, ids, 'ANNEXURE_1');
    const r = await t.as('user').post(`/batches/${draft}/purchase-orders`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/Approve the batch/);
    const b = await approvedBatch(t, 'ANNEXURE_1');
    await t.as('super').post(`/batches/${b.batchId}/cancel`, { reason: 'Test cancellation' });
    const c = await t.as('user').post(`/batches/${b.batchId}/purchase-orders`);
    expect(c.status).toBe(409);
    expect(c.body.message).toMatch(/cancelled/);
  });

  it('a new template version replaces the active one; earlier POs and their PDFs stay as they were', async () => {
    const v2 = await t.as('super').post(`/po-templates/${global.templateId}/versions`, {});
    expect(v2.status).toBe(201);
    expect(v2.body.data).toMatchObject({ version: 2, status: 'DRAFT', company_name: 'Test Company Pvt Ltd' });
    const saved = await t.as('super').put(`/po-template-versions/${v2.body.data.id}`, content({ company_name: 'Renamed Company Pvt Ltd' }));
    expect(saved.status).toBe(200);
    const act = await t.as('super').post(`/po-template-versions/${v2.body.data.id}/activate`, { reason: 'Test: new letterhead' });
    expect(act.status).toBe(200);
    expect(act.body.data.replaced).toMatchObject({ id: global.versionId, status: 'INACTIVE' });

    const history = await t.as('management').get(`/po-templates/${global.templateId}/history`);
    expect(history.status).toBe(403);
    const h = await t.as('super').get(`/po-templates/${global.templateId}/history`);
    expect(h.body.data.activations.map((x: { action: string; version: number }) => `${x.action} v${x.version}`)).toEqual([
      'ACTIVATED v2',
      'DEACTIVATED v1',
      'ACTIVATED v1',
    ]);

    const old = await t.as('user').get(`/purchase-orders/${firstPo.id}`);
    expect(old.body.data).toMatchObject({ template_version: 1, template_version_id: global.versionId });
    expect(old.body.data.content.template.company.name).toBe('Test Company Pvt Ltd');
    const file = await binary(t.as('user').get(`/purchase-orders/${firstPo.id}/download`));
    expect(sha(file.body as Buffer)).toBe(firstSha);
  });

  it('a PO is cancelled with a reason, never changed or deleted; the next one gets a new number', async () => {
    expect((await t.as('user').post(`/purchase-orders/${firstPo.id}/cancel`, { reason: 'Quantity corrected' })).status).toBe(403);
    const c = await t.as('admin').post(`/purchase-orders/${firstPo.id}/cancel`, { reason: 'Quantity corrected' });
    expect(c.status).toBe(200);
    expect(c.body.data).toMatchObject({ status: 'CANCELLED', cancel_reason: 'Quantity corrected', cancelled_by_name: 'Test admin' });
    expect((await t.as('admin').post(`/purchase-orders/${firstPo.id}/cancel`, { reason: 'Again' })).status).toBe(409);

    await expect(t.db.query("UPDATE purchase_orders SET total_amount = 1, taxable_amount = 1, gst_amount = 0 WHERE id = $1", [firstPo.id])).rejects.toThrow(/history/);
    await expect(t.db.query('DELETE FROM purchase_orders WHERE id = $1', [firstPo.id])).rejects.toThrow(/history/);
    await expect(
      t.db.query("UPDATE documents SET deleted_at = now() WHERE id = (SELECT document_id FROM purchase_orders WHERE id = $1)", [firstPo.id]),
    ).rejects.toThrow(/history/);

    const r = await t.as('user').post(`/batches/${a1.batchId}/purchase-orders`);
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ po_number: 'SARTHI/PO/2026-27/0003', template_version: 2 });
    expect(r.body.data.content.template.company.name).toBe('Renamed Company Pvt Ltd');

    const batch = await t.as('super').get(`/batches/${a1.batchId}`);
    expect(batch.body.data.purchase_orders.map((p: { po_number: string; status: string }) => `${p.po_number} ${p.status}`)).toEqual([
      'SARTHI/PO/2026-27/0003 ISSUED',
      'SARTHI/PO/2026-27/0001 CANCELLED',
    ]);
    const history = await t.as('super').get(`/batches/${a1.batchId}/history`);
    expect(history.body.data.filter((x: { action: string }) => x.action.startsWith('purchase_order.')).map((x: { action: string }) => x.action)).toEqual([
      'purchase_order.generate',
      'purchase_order.cancel',
      'purchase_order.generate',
    ]);

    const list = await t.as('user').get('/purchase-orders?status=ISSUED&search=2026-27');
    expect(list.status).toBe(200);
    expect(list.body.meta.total).toBe(2);
    expect((await t.as('management').get('/purchase-orders')).status).toBe(403);
  });

  it('the most specific active template applies; activating another of the same scope replaces it', async () => {
    const b = await approvedBatch(t, 'ANNEXURE_1');
    const program = await activeTemplate('PROG', { number_format: 'PRG/{YY}/{SEQ:3}' }, { program_id: b.programId });
    expect((await t.as('user').get(`/po-templates/applicable?batch_id=${b.batchId}`)).body.data.id).toBe(program.versionId);
    const r = await t.as('user').post(`/batches/${b.batchId}/purchase-orders`);
    expect(r.body.data).toMatchObject({ po_number: 'PRG/26/001', template_id: program.templateId });

    const other = await activeTemplate('GLOBAL2');
    const g1 = await t.as('super').get(`/po-templates/${global.templateId}`);
    expect(g1.body.data.active_version).toBeNull();
    const p = await t.as('super').get(`/po-templates/${program.templateId}`);
    expect(p.body.data.active_version.id).toBe(program.versionId);
    const elsewhere = await approvedBatch(t, 'ANNEXURE_2');
    expect((await t.as('user').get(`/po-templates/applicable?batch_id=${elsewhere.batchId}`)).body.data.id).toBe(other.versionId);
    expect((await t.as('super').delete(`/po-templates/${program.templateId}`, { reason: 'Test' })).status).toBe(409);
  });

  it('values the PO on the approved candidates when the setting says so, and starts a new counter in a new financial year', async () => {
    expect((await t.as('super').patch('/settings', { po_quantity_basis: 'APPROVED_ELSE_ORIGINAL' })).status).toBe(200);
    const b = await approvedBatch(t, 'ANNEXURE_2', { approved_quantity: 28 });
    setToday('2027-04-02');
    const r = await t.as('user').post(`/batches/${b.batchId}/purchase-orders`);
    expect(r.status).toBe(201);
    expect(r.body.data).toMatchObject({ po_number: 'SARTHI/PO/2027-28/0001', quantity: 28, total_amount: '280000.00' });
    setToday('2026-12-18');
    await t.as('super').patch('/settings', { po_quantity_basis: 'ORIGINAL' });
  });
});
