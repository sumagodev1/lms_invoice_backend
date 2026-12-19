import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type request from 'supertest';
import { annexure1 } from '../src/domain/invoicing/annexure1';
import type { EligibilityContext, MilestoneTerms } from '../src/domain/milestones/types';
import { jobOf, runJob } from '../src/jobs/jobs';
import { setToday } from '../src/lib/dates';
import { addressLines } from '../src/lib/format';
import { approvedBatch, createTestContext, needVerifications, type TestContext } from './helpers/app';

/*
 * An invoice can be generated as soon as the Annexure's own condition is met (OPEN_QUESTIONS Q-63): nobody verifies it first.
 * And the logo of the company on it. All values are made up.
 */
let t: TestContext;
let companyId: string;
const COMPANY = {
  name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A',
  bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch',
};
/* 1×1 PNGs: one and another. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const OTHER = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

beforeAll(async () => {
  t = await createTestContext();
  const co = await t.as('super').post('/company-profiles', COMPANY);
  expect(co.status, JSON.stringify(co.body)).toBe(201);
  companyId = co.body.data.id;
  expect((await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5' })).status).toBe(201);
});
afterAll(() => setToday('2026-12-18'));

const refresh = () => runJob(jobOf('milestone-refresh')!);
const at = async (batchId: string, i: number) => (await t.as('super').get(`/batches/${batchId}`)).body.data.milestones[i] as { id: string; blockers: string[] };
const binary = (r: request.Test) =>
  r.buffer(true).parse((res, cb) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });

describe('an invoice is ready when the condition of the Annexure is met', () => {
  let batchId: string;
  it('waits for the day, then needs no verification', async () => {
    ({ batchId } = await approvedBatch(t, 'ANNEXURE_1'));
    expect(await at(batchId, 0)).toMatchObject({ status: 'UPCOMING', can_generate: false });
    expect((await t.as('super').post(`/batch-milestones/${(await at(batchId, 0)).id}/invoices`)).status).toBe(409);
    setToday('2027-01-01');
    await refresh();
    expect(await at(batchId, 0)).toMatchObject({ status: 'DUE', can_generate: true, blockers: [], needed_verifications: [] });
    expect((await t.as('super').get(`/batch-milestones/${(await at(batchId, 0)).id}/details`)).body.data.milestone.required_verifications).toEqual([]);
  });

  it('the student count is changed, the invoice generated on it, and its PDF downloaded at once', async () => {
    const m = await at(batchId, 0);
    expect((await t.as('super').patch(`/batch-milestones/${m.id}/invoice-quantity`, { quantity: 27, reason: 'Three left' })).status).toBe(200);
    const r = await t.as('super').post(`/batch-milestones/${m.id}/invoices`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.invoice_quantity ?? r.body.data.content.line.quantity).toBe(27);
    const pdf = await binary(t.as('super').get(`/invoices/${r.body.data.id}/download`));
    expect(pdf.status).toBe(200);
    expect((pdf.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('the placement still needs its figures: they are the condition itself', async () => {
    setToday('2027-12-31');
    await refresh();
    expect(await at(batchId, 1)).toMatchObject({ status: 'DUE', can_generate: true, needed_verifications: [] });
    const last = await at(batchId, 2);
    expect(last).toMatchObject({ can_generate: false, needed_verifications: ['PLACEMENT'] });
    expect(last.blockers).toContain('Placement verification has not been submitted');
    setToday('2027-01-01');
  });

  it('can be made to wait for verifications again, at once and for batches already running', async () => {
    const other = (await approvedBatch(t, 'ANNEXURE_1')).batchId;
    expect(await at(other, 0)).toMatchObject({ can_generate: true });
    expect((await t.as('user').patch('/settings', { invoice_needs_verification: true })).status).toBe(403);
    await needVerifications(t);
    expect(await at(other, 0)).toMatchObject({ can_generate: false, blockers: ['Commencement verification has not been submitted'], needed_verifications: ['COMMENCEMENT'] });
    await needVerifications(t, false);
    expect(await at(other, 0)).toMatchObject({ can_generate: true, blockers: [] });
  });

  it('asks for a document only where there is a verification to put it on', () => {
    const m = { eligibility_type: 'COMMENCEMENT', required_verifications: [], required_documents: [{ code: 'X', label: 'Attendance sheet' }], requires_approval: true, placement_threshold: null } as unknown as MilestoneTerms;
    const ctx: EligibilityContext = { today: '2027-01-05', verify: false, batch: { status: 'APPROVED', start_date: '2027-01-01', end_date: '2027-03-31' }, verifications: new Map() };
    expect(annexure1().conditionBlockers(m, ctx)).toEqual([]);
    expect(annexure1().conditionBlockers(m, { ...ctx, verify: true })).toEqual(['Commencement verification has not been submitted', 'Document missing: Attendance sheet']);
    const placement = { ...m, eligibility_type: 'PLACEMENT', placement_threshold: '75.00', required_documents: [{ code: 'E', label: 'Placement evidence' }] } as unknown as MilestoneTerms;
    expect(annexure1().conditionBlockers(placement, ctx)).toEqual(['Placement verification has not been submitted', 'Document missing: Placement evidence']);
  });
});

describe('the logo on the invoice', () => {
  const generate = async () => {
    const r = await t.as('super').post(`/batch-milestones/${(await at((await approvedBatch(t, 'ANNEXURE_1')).batchId, 0)).id}/invoices`);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.data.id as string;
  };
  const logo = (id: string) => binary(t.as('user').get(`/invoices/${id}/logo`));

  it('is the one of the day it was issued', async () => {
    const without = await generate();
    expect((await t.as('super').post(`/company-profiles/${companyId}/logo`).attach('file', PNG, 'logo.png')).status).toBe(200);
    const first = await generate();
    expect((await t.as('super').post(`/company-profiles/${companyId}/logo`).attach('file', OTHER, 'logo.png')).status).toBe(200);
    const second = await generate();

    expect((await t.as('user').get(`/invoices/${without}/logo`)).status).toBe(404);
    const a = await logo(first);
    expect([a.status, a.headers['content-type'], (a.body as Buffer).equals(PNG)]).toEqual([200, 'image/png', true]);
    expect(((await logo(second)).body as Buffer).equals(OTHER)).toBe(true);
    const size = async (id: string) => ((await binary(t.as('super').get(`/invoices/${id}/download`))).body as Buffer).length;
    expect(await size(first)).toBeGreaterThan(await size(without));
  });
});

describe('an address as it is printed', () => {
  it('keeps the lines entered and breaks a long one after its commas', () => {
    expect(addressLines('The Example, Fourth Floor, Behind Sample Petrol Pump, Sample Nagar, Nashik, Maharashtra 422000')).toEqual([
      'The Example, Fourth Floor,', 'Behind Sample Petrol Pump, Sample Nagar,', 'Nashik, Maharashtra 422000',
    ]);
    expect(addressLines(' 1 Test Road, \r\n\r\nPune 411001 ')).toEqual(['1 Test Road,', 'Pune 411001']);
    expect(addressLines('Plot 1,000 of the very long industrial estate road,Pune')).toEqual(['Plot 1,000 of the very long industrial estate road,', 'Pune']);
    expect(addressLines('')).toEqual([]);
  });
});
