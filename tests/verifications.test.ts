import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { approvedBatch, createTestContext, milestonesOf, type TestContext } from './helpers/app';

/* The placement of a batch, the only thing that is verified (OPEN_QUESTIONS Q-68): its last milestone waits for it. */
let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
afterAll(() => setToday('2026-12-18'));

const PDF = Buffer.from('%PDF-1.4\n% test-only document\n%%EOF\n');
const PLACED = { event_date: '2027-06-30', placement: { successful_candidates: 20, employed: 15, self_employed: 0, in_both: 0 } };
const submit = (batchId: string, body: object = PLACED, who: 'user' | 'admin' | 'super' = 'user') => t.as(who).post(`/batches/${batchId}/verifications`, body);
const last = async (batchId: string) => (await milestonesOf(t, batchId)).at(-1)!;
const ended = async (annexure: 'ANNEXURE_1' | 'ANNEXURE_2' = 'ANNEXURE_1') => {
  const { batchId } = await approvedBatch(t, annexure);
  setToday('2027-07-01');
  return batchId;
};

describe('placement (threshold 75%)', () => {
  it('below 75% blocks the final milestone; 75% with evidence opens it', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_2');
    setToday('2027-07-01');
    const bad = await submit(batchId, { event_date: '2027-06-30', placement: { successful_candidates: 20, employed: 12, self_employed: 3, in_both: 1 } });
    expect(bad.status).toBe(201);
    expect(bad.body.data.placement).toMatchObject({ placed: 14, placement_percentage: '70.00' });
    await t.as('admin').post(`/verifications/${bad.body.data.id}/approve`, {});
    expect((await milestonesOf(t, batchId))[3]!.blockers).toEqual(['Document missing: Placement evidence', 'Placement 70.00% is below the required 75.00%']);

    await t.as('admin').post(`/verifications/${bad.body.data.id}/withdraw`, { reason: 'Recounted placements' });
    const good = await submit(batchId, { event_date: '2027-06-30', placement: { successful_candidates: 20, employed: 12, self_employed: 4, in_both: 1 } });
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

  it('goes from submitted to approved, one at a time, each step by whom may do it', async () => {
    const id = await ended();
    expect((await last(id)).blockers).toContain('Placement verification has not been submitted');
    expect((await submit(id, { ...PLACED, event_date: '2027-07-02' })).status).toBe(422);
    const v = await submit(id);
    expect(v.status).toBe(201);
    expect((await last(id)).blockers).toContain('Placement verification is waiting for approval');
    expect((await submit(id)).status).toBe(409);
    expect((await t.as('payment').post(`/verifications/${v.body.data.id}/approve`, {})).status).toBe(403);
    expect((await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {})).status).toBe(200);
    expect((await last(id)).blockers).toEqual(['Document missing: Placement evidence']);
    expect((await t.as('user').post(`/verifications/${v.body.data.id}/withdraw`, { reason: 'Wrong date' })).status).toBe(403);
    expect((await t.as('admin').post(`/verifications/${v.body.data.id}/withdraw`, { reason: 'Wrong date entered' })).status).toBe(200);
    expect((await last(id)).blockers).toContain('Placement verification has not been submitted');
  });

  it('is rejected with a reason, and submitted again; whoever submitted it may also approve it', async () => {
    const id = await ended();
    const v = await submit(id);
    expect((await t.as('admin').post(`/verifications/${v.body.data.id}/reject`, {})).status).toBe(422);
    expect((await t.as('admin').post(`/verifications/${v.body.data.id}/reject`, { reason: 'The list is incomplete' })).body.data.status).toBe('REJECTED');
    expect((await last(id)).blockers).toContain('Placement verification has not been submitted');
    const again = await submit(id, PLACED, 'admin');
    expect(again.status).toBe(201);
    expect((await t.as('admin').post(`/verifications/${again.body.data.id}/approve`, {})).status).toBe(200);
  });

  it('refuses impossible figures, and none at all', async () => {
    const id = await ended('ANNEXURE_2');
    const r = await submit(id, { event_date: '2027-06-30', placement: { successful_candidates: 31, employed: 30, self_employed: 5, in_both: 0 } });
    expect(r.status).toBe(422);
    expect(r.body.error.details.map((d: { field: string }) => d.field)).toEqual(['body.placement.successful_candidates', 'body.placement']);
    expect((await submit(id, { event_date: '2027-06-30' })).status).toBe(422);
  });
});

describe('nothing else is verified', () => {
  it('another kind is refused, and the other milestones need only their day', async () => {
    const id = await ended();
    expect((await submit(id, { kind: 'COMMENCEMENT', event_date: '2027-01-02' })).status).toBe(422);
    const [m1, m2] = await milestonesOf(t, id);
    for (const m of [m1!, m2!]) expect(m).toMatchObject({ status: 'DUE', can_generate: true, blockers: [] });
  });

  it('one recorded before stays as history: it is listed, stops nothing, and nobody changes it', async () => {
    const id = await ended();
    const old = (await t.db.query<{ id: string }>("INSERT INTO milestone_verifications (batch_id, kind, event_date, submitted_by) VALUES ($1, 'COMPLETION', '2027-03-31', $2) RETURNING id", [id, t.users.user.id])).rows[0]!.id;
    const list = (await t.as('user').get(`/batches/${id}/verifications`)).body.data as { id: string; kind: string; status: string }[];
    expect(list).toEqual([expect.objectContaining({ id: old, kind: 'COMPLETION', status: 'SUBMITTED' })]);
    for (const step of ['approve', 'reject', 'withdraw']) expect((await t.as('admin').post(`/verifications/${old}/${step}`, step === 'approve' ? {} : { reason: 'Not used any more' })).status, step).toBe(409);
    expect((await t.as('user').post(`/verifications/${old}/documents`).field('kind', 'OTHER').attach('file', PDF, 'a.pdf')).status).toBe(409);
    expect((await milestonesOf(t, id))[1]).toMatchObject({ can_generate: true, blockers: [] });
    expect((await submit(id)).status).toBe(201);
  });
});

describe('evidence files', () => {
  it('refuses a file whose content is not what its name says', async () => {
    const v = await submit(await ended());
    const fake = await t.as('user').post(`/verifications/${v.body.data.id}/documents`).field('kind', 'PLACEMENT_EVIDENCE').attach('file', Buffer.from('MZ not a pdf'), 'sheet.pdf');
    expect(fake.status).toBe(422);
    expect((await t.as('user').post(`/verifications/${v.body.data.id}/documents`).attach('file', PDF, 'sheet.pdf')).status).toBe(422);
  });

  it('are fixed once the placement is approved', async () => {
    const v = await submit(await ended());
    const add = (name: string) => t.as('user').post(`/verifications/${v.body.data.id}/documents`).field('kind', 'PLACEMENT_EVIDENCE').attach('file', PDF, name);
    const up = await add('sheet.pdf');
    await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {});
    expect((await t.as('user').delete(`/verification-documents/${up.body.data.documents[0].id}`, { reason: 'Wrong file' })).status).toBe(409);
    expect((await add('two.pdf')).status).toBe(409);
  });
});
