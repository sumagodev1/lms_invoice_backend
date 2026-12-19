import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { approvedBatch, createTestContext, milestonesOf, needVerifications, type TestContext } from './helpers/app';

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
  await needVerifications(t);
});
afterAll(() => setToday('2026-12-18'));

const PDF = Buffer.from('%PDF-1.4\n% test-only document\n%%EOF\n');

const submit = (batchId: string, body: object, who: 'user' | 'admin' | 'super' = 'user') => t.as(who).post(`/batches/${batchId}/verifications`, body);

describe('Annexure 1: commencement', () => {
  it('becomes invoiceable only after an approved commencement verification', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    setToday('2027-01-05');
    await t.as('super').post('/jobs/milestone-refresh/run');
    expect((await milestonesOf(t, batchId))[0]!.blockers).toEqual(['Commencement verification has not been submitted']);

    expect((await submit(batchId, { kind: 'COMMENCEMENT', event_date: '2027-01-09' })).status).toBe(422);
    const v = await submit(batchId, { kind: 'COMMENCEMENT', event_date: '2027-01-02' });
    expect(v.status).toBe(201);
    expect((await milestonesOf(t, batchId))[0]!.blockers).toEqual(['Commencement verification is waiting for approval']);

    const dup = await submit(batchId, { kind: 'COMMENCEMENT', event_date: '2027-01-02' });
    expect(dup.status).toBe(409);

    expect((await t.as('payment').post(`/verifications/${v.body.data.id}/approve`, {})).status).toBe(403);
    const ok = await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {});
    expect(ok.status).toBe(200);
    const m1 = (await milestonesOf(t, batchId))[0]!;
    expect(m1).toMatchObject({ status: 'DUE', can_generate: true, blockers: [] });

    const w = await t.as('user').post(`/verifications/${v.body.data.id}/withdraw`, { reason: 'Wrong date' });
    expect(w.status).toBe(403);
    expect((await t.as('admin').post(`/verifications/${v.body.data.id}/withdraw`, { reason: 'Wrong date entered' })).status).toBe(200);
    expect((await milestonesOf(t, batchId))[0]!.can_generate).toBe(false);
  });

  it('completion needs both completion and certification', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    setToday('2027-04-02');
    const c = await submit(batchId, { kind: 'COMPLETION', event_date: '2027-03-31' });
    await t.as('admin').post(`/verifications/${c.body.data.id}/approve`, {});
    expect((await milestonesOf(t, batchId))[1]!.blockers).toEqual(['Certification verification has not been submitted']);
    const cert = await submit(batchId, { kind: 'CERTIFICATION', event_date: '2027-04-01' });
    await t.as('admin').post(`/verifications/${cert.body.data.id}/approve`, {});
    expect((await milestonesOf(t, batchId))[1]!).toMatchObject({ status: 'DUE', can_generate: true });
  });

  it('a rejection needs a reason and keeps the milestone blocked', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    setToday('2027-01-05');
    const v = await submit(batchId, { kind: 'COMMENCEMENT', event_date: '2027-01-02' });
    expect((await t.as('admin').post(`/verifications/${v.body.data.id}/reject`, {})).status).toBe(422);
    const r = await t.as('admin').post(`/verifications/${v.body.data.id}/reject`, { reason: 'Attendance sheet missing' });
    expect(r.body.data.status).toBe('REJECTED');
    expect((await milestonesOf(t, batchId))[0]!.blockers).toEqual(['Commencement verification has not been submitted']);
    expect((await submit(batchId, { kind: 'COMMENCEMENT', event_date: '2027-01-02' })).status).toBe(201);
  });
});

describe('placement (Annexure 2, threshold 75%)', () => {
  it('below 75% blocks the final milestone; 75% with evidence opens it', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_2');
    setToday('2027-07-01');
    const bad = await submit(batchId, { kind: 'PLACEMENT', event_date: '2027-06-30', placement: { successful_candidates: 20, employed: 12, self_employed: 3, in_both: 1 } });
    expect(bad.status).toBe(201);
    expect(bad.body.data.placement).toMatchObject({ placed: 14, placement_percentage: '70.00' });
    await t.as('admin').post(`/verifications/${bad.body.data.id}/approve`, {});
    expect((await milestonesOf(t, batchId))[3]!.blockers).toEqual(['Document missing: Placement evidence', 'Placement 70.00% is below the required 75.00%']);

    await t.as('admin').post(`/verifications/${bad.body.data.id}/withdraw`, { reason: 'Recounted placements' });
    const good = await submit(batchId, { kind: 'PLACEMENT', event_date: '2027-06-30', placement: { successful_candidates: 20, employed: 12, self_employed: 4, in_both: 1 } });
    expect(good.body.data.placement.placement_percentage).toBe('75.00');
    const up = await t.as('user').post(`/verifications/${good.body.data.id}/documents`).field('kind', 'placement_evidence').attach('file', PDF, 'placements.pdf');
    expect(up.status).toBe(201);
    expect(up.body.data.documents).toHaveLength(1);
    await t.as('admin').post(`/verifications/${good.body.data.id}/approve`, {});
    expect((await milestonesOf(t, batchId))[3]!).toMatchObject({ status: 'DUE', can_generate: true, blockers: [] });

    /* The management role is dashboard-only by default: no access to evidence files. */
    expect((await t.as('management').get(`/verification-documents/${up.body.data.documents[0].id}/download`)).status).toBe(403);
    const dl = await t
      .as('user')
      .get(`/verification-documents/${up.body.data.documents[0].id}/download`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(dl.status).toBe(200);
    expect(dl.headers['content-type']).toBe('application/pdf');
    expect(Buffer.from(dl.body).equals(PDF)).toBe(true);
  });

  it('refuses impossible placement figures', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_2');
    setToday('2027-07-01');
    const r = await submit(batchId, { kind: 'PLACEMENT', event_date: '2027-06-30', placement: { successful_candidates: 31, employed: 30, self_employed: 5, in_both: 0 } });
    expect(r.status).toBe(422);
    const fields = r.body.error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(['body.placement.successful_candidates', 'body.placement']);
    expect((await submit(batchId, { kind: 'PLACEMENT', event_date: '2027-06-30' })).status).toBe(422);
  });

  it('mid-course (Annexure 2 M1) needs its own verification, due on 15 Feb', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_2');
    setToday('2027-02-15');
    await t.as('super').post('/jobs/milestone-refresh/run');
    const m1 = (await milestonesOf(t, batchId))[0]!;
    expect(m1.status).toBe('DUE');
    expect(m1.blockers).toEqual(['Mid-course verification has not been submitted']);
  });
});

describe('evidence files', () => {
  it('refuses a file whose content is not what its name says', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    setToday('2027-01-05');
    const v = await submit(batchId, { kind: 'COMMENCEMENT', event_date: '2027-01-02' });
    const fake = await t.as('user').post(`/verifications/${v.body.data.id}/documents`).field('kind', 'ATTENDANCE').attach('file', Buffer.from('MZ not a pdf'), 'sheet.pdf');
    expect(fake.status).toBe(422);
    const noKind = await t.as('user').post(`/verifications/${v.body.data.id}/documents`).attach('file', PDF, 'sheet.pdf');
    expect(noKind.status).toBe(422);
  });

  it('documents are fixed once the verification is approved', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    setToday('2027-01-05');
    const v = await submit(batchId, { kind: 'COMMENCEMENT', event_date: '2027-01-02' });
    const up = await t.as('user').post(`/verifications/${v.body.data.id}/documents`).field('kind', 'ATTENDANCE').attach('file', PDF, 'sheet.pdf');
    await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {});
    const del = await t.as('user').delete(`/verification-documents/${up.body.data.documents[0].id}`, { reason: 'Wrong file' });
    expect(del.status).toBe(409);
    const more = await t.as('user').post(`/verifications/${v.body.data.id}/documents`).field('kind', 'ATTENDANCE').attach('file', PDF, 'two.pdf');
    expect(more.status).toBe(409);
  });
});

describe('maker-checker setting (Q-25)', () => {
  it('when switched off, another user must approve', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    setToday('2027-01-05');
    expect((await t.as('super').patch('/settings', { verification_self_approval: false })).status).toBe(200);
    const v = await submit(batchId, { kind: 'COMMENCEMENT', event_date: '2027-01-02' }, 'admin');
    expect((await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {})).status).toBe(403);
    expect((await t.as('super').post(`/verifications/${v.body.data.id}/approve`, {})).status).toBe(200);
    await t.as('super').patch('/settings', { verification_self_approval: true });
  });
});
