import { beforeAll, describe, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { annexureId, approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, milestonesOf, needVerifications, type TestContext } from './helpers/app';

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
  await needVerifications(t);
});

describe('manual batch entry', () => {
  it('creates a draft with every field marked as entered by hand', async () => {
    const ids = await makeCourse(t);
    const id = await makeBatch(t, ids, 'ANNEXURE_1', { approved_quantity: 28, client_po_number: '4500000001' });
    const r = await t.as('super').get(`/batches/${id}`);
    expect(r.body.data).toMatchObject({ status: 'DRAFT', source: 'MANUAL', batch_quantity: 30, approved_quantity: 28, client_po_number: '4500000001' });
    expect(r.body.data.field_sources.start_date).toBe('MANUAL');
    expect(r.body.data.milestones).toEqual([]);
  });

  it('refuses an end date before the start date and more approved candidates than the batch', async () => {
    const ids = await makeCourse(t);
    const r = await t.as('super').post('/batches', {
      program_id: ids.programId,
      course_id: ids.courseId,
      name: 'Bad dates',
      batch_quantity: 10,
      approved_quantity: 11,
      start_date: '2027-03-01',
      end_date: '2027-02-01',
      annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
    });
    expect(r.status).toBe(422);
    expect(r.body.error.details.map((d: { field: string }) => d.field)).toEqual(['body.end_date', 'body.approved_quantity']);
  });

  it('refuses a course of another program and a duplicate batch name for the course', async () => {
    const a = await makeCourse(t);
    const b = await makeCourse(t);
    const wrong = await t.as('super').post('/batches', {
      program_id: a.programId,
      course_id: b.courseId,
      name: 'Mixed',
      batch_quantity: 10,
      start_date: '2027-01-01',
      end_date: '2027-02-01',
      annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
    });
    expect(wrong.status).toBe(422);
    await makeBatch(t, a, 'ANNEXURE_1', { name: 'Morning' });
    await expect(makeBatch(t, a, 'ANNEXURE_1', { name: 'MORNING' })).rejects.toThrow(/DUPLICATE/);
  });

  it('only a draft can be deleted', async () => {
    const ids = await makeCourse(t);
    const id = await makeBatch(t, ids, 'ANNEXURE_1');
    expect((await t.as('super').delete(`/batches/${id}`)).status).toBe(200);
    expect((await t.as('super').get(`/batches/${id}`)).status).toBe(404);
  });
});

describe('approval starts the financial workflow', () => {
  it('Annexure 1: snapshot and three milestones 50/40/10 with their expected dates', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const b = await t.as('super').get(`/batches/${batchId}`);
    expect(b.body.data.status).toBe('APPROVED');
    expect(b.body.data.snapshot.revision).toBe(1);
    expect(b.body.data.snapshot.terms.financial.fee_per_student).toBe('10000.00');
    expect(b.body.data.milestones.map((m: { needed_verifications: string[] }) => m.needed_verifications)).toEqual([['COMMENCEMENT'], ['COMPLETION', 'CERTIFICATION'], ['PLACEMENT']]);
    const ms = await milestonesOf(t, batchId);
    expect(ms.map((m) => [m.code, m.percentage, m.expected_date])).toEqual([
      ['M1', '50.00', '2027-01-01'],
      ['M2', '40.00', '2027-03-31'],
      ['M3', '10.00', '2027-06-29'],
    ]);
    expect(ms.every((m) => m.invoice_quantity === 30)).toBe(true);
    /* Today is 2026-12-18: M1 (01 Jan) is within the 30-day upcoming window, M2 is not. */
    expect(ms.map((m) => m.status)).toEqual(['UPCOMING', 'NOT_DUE', 'NOT_DUE']);
  });

  it('Annexure 2: four milestones 40/30/20/10, mid-course on 15 Feb', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_2');
    const ms = await milestonesOf(t, batchId);
    expect(ms.map((m) => [m.code, m.percentage, m.expected_date])).toEqual([
      ['M1', '40.00', '2027-02-15'],
      ['M2', '30.00', '2027-03-31'],
      ['M3', '20.00', '2027-03-31'],
      ['M4', '10.00', '2027-06-29'],
    ]);
  });

  it('the invoice quantity defaults to the approved candidates (Q-1)', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { approved_quantity: 25 });
    expect((await milestonesOf(t, batchId)).map((m) => m.invoice_quantity)).toEqual([25, 25, 25]);
  });

  it('without a financial configuration the batch is approved, and milestones come by themselves once it exists', async () => {
    const ids = await makeCourse(t);
    const id = await makeBatch(t, ids, 'ANNEXURE_1');
    const r = await t.as('super').post(`/batches/${id}/approve`);
    expect(r.status).toBe(200);
    expect(r.body.data.financial).toEqual({ initialized: false, problem: expect.stringMatching(/No active financial configuration/) });
    expect((await t.as('super').post(`/batches/${id}/initialize`)).status).toBe(409);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    expect(await milestonesOf(t, id)).toHaveLength(3);
    /* There is nothing left to start by hand. */
    expect((await t.as('super').post(`/batches/${id}/initialize`)).status).toBe(409);
  });

  it('an incomplete draft cannot be approved', async () => {
    await t.db.query(`INSERT INTO batches (name, source, field_sources) VALUES ('Partial', 'API', '{}')`);
    const id = (await t.db.query<{ id: string }>("SELECT id FROM batches WHERE name = 'Partial'")).rows[0]!.id;
    const r = await t.as('super').post(`/batches/${id}/approve`);
    expect(r.status).toBe(422);
    expect(r.body.error.details.length).toBeGreaterThanOrEqual(5);
  });

  it('the snapshot cannot be changed in the database', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    await expect(t.db.query("UPDATE batch_financial_snapshots SET reason = 'x' WHERE batch_id = $1", [batchId])).rejects.toThrow(/history/);
  });
});

describe('after approval', () => {
  it('financial terms are locked; dates change only with a reason and move the expected dates', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_2');
    const locked = await t.as('super').patch(`/batches/${batchId}`, { batch_quantity: 50, reason: 'More candidates' });
    expect(locked.status).toBe(409);
    expect((await t.as('super').patch(`/batches/${batchId}`, { course_id: courseId, reason: 'x y z' })).status).toBe(409);
    expect((await t.as('super').patch(`/batches/${batchId}`, { end_date: '2027-04-30' })).status).toBe(422);
    const r = await t.as('super').patch(`/batches/${batchId}`, { end_date: '2027-04-30', approved_quantity: 27, reason: 'Batch extended by the client' });
    expect(r.status).toBe(200);
    const ms = await milestonesOf(t, batchId);
    expect(ms.map((m) => m.expected_date)).toEqual(['2027-03-02', '2027-04-30', '2027-04-30', '2027-07-29']);
    expect(ms.every((m) => m.invoice_quantity === 27)).toBe(true);
    const history = await t.as('super').get(`/batches/${batchId}/history`);
    const update = history.body.data.find((h: { action: string }) => h.action === 'batch.update');
    expect(update).toMatchObject({ reason: 'Batch extended by the client', before: { end_date: '2027-03-31' }, after: { end_date: '2027-04-30' } });
  });

  it('cancelling keeps the batch and marks its milestones cancelled', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    expect((await t.as('super').post(`/batches/${batchId}/cancel`, {})).status).toBe(422);
    const r = await t.as('super').post(`/batches/${batchId}/cancel`, { reason: 'Batch did not start' });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('CANCELLED');
    expect((await milestonesOf(t, batchId)).every((m) => m.status === 'CANCELLED')).toBe(true);
    expect((await t.as('super').delete(`/batches/${batchId}`)).status).toBe(409);
  });

  it('dates move milestones into Upcoming and Due by themselves', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    setToday('2026-12-20');
    await t.as('super').post('/jobs/milestone-refresh/run');
    expect((await milestonesOf(t, batchId))[0]!.status).toBe('UPCOMING');
    setToday('2027-01-01');
    const run = await t.as('super').post('/jobs/milestone-refresh/run');
    expect(run.body.data.status).toBe('SUCCESS');
    const m1 = (await milestonesOf(t, batchId))[0]!;
    expect(m1.status).toBe('DUE');
    expect(m1.can_generate).toBe(false);
    expect(m1.blockers).toEqual(['Commencement verification has not been submitted']);
    setToday('2026-12-18');
  });

  it('a milestone can be marked Not Eligible and back, with a reason', async () => {
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    const m3 = (await milestonesOf(t, batchId))[2]!;
    expect((await t.as('user').post(`/batch-milestones/${m3.id}/not-eligible`, { reason: 'Placement not achieved' })).status).toBe(403);
    const r = await t.as('admin').post(`/batch-milestones/${m3.id}/not-eligible`, { reason: 'Placement not achieved' });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('NOT_ELIGIBLE');
    const back = await t.as('admin').post(`/batch-milestones/${m3.id}/eligible-again`, { reason: 'Entered on the wrong batch' });
    expect(back.body.data.status).toBe('NOT_DUE');
  });

  it('a terms revision is a new snapshot revision with a reason', async () => {
    const { batchId, courseId } = await approvedBatch(t, 'ANNEXURE_1');
    const draft = await t.as('super').post('/financial-configs', {
      course_id: courseId,
      annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
      fee_per_student: '9000',
      gst_rate: '18',
      effective_from: '2027-01-01',
    });
    expect((await t.as('super').post(`/financial-configs/${draft.body.data.id}/activate`, { supersede: true })).status).toBe(200);
    expect((await t.as('user').post(`/batches/${batchId}/revise-terms`, { reason: 'Corrected rate' })).status).toBe(403);
    const r = await t.as('super').post(`/batches/${batchId}/revise-terms`, { reason: 'Corrected rate per amended bid' });
    expect(r.status).toBe(200);
    expect(r.body.data.snapshot.revision).toBe(2);
    expect(r.body.data.snapshot.terms.financial.fee_per_student).toBe('9000.00');
    const snaps = await t.db.query<{ revision: number; reason: string | null }>('SELECT revision, reason FROM batch_financial_snapshots WHERE batch_id = $1 ORDER BY revision', [batchId]);
    expect(snaps.rows).toEqual([
      { revision: 1, reason: null },
      { revision: 2, reason: 'Corrected rate per amended bid' },
    ]);
    expect((await milestonesOf(t, batchId))).toHaveLength(3);
  });
});
