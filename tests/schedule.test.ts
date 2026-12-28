import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { jobOf, JOBS, runJob } from '../src/jobs/jobs';
import { setToday } from '../src/lib/dates';
import { annexureId, approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, milestonesOf, type RoleKey, type TestContext } from './helpers/app';

/*
 * From the moment a course has its Annexure: the batches start, the schedule counts from invoice to invoice, and people are told.
 * Invoices are issued only by a user (OPEN_QUESTIONS Q-73).
 */
let t: TestContext;
let a1: string;
let a2: string;

beforeAll(async () => {
  t = await createTestContext();
  a1 = await annexureId(t.db, 'ANNEXURE_1');
  a2 = await annexureId(t.db, 'ANNEXURE_2');
  const company = await t.as('super').put('/company', {
    name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A',
    bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch',
  });
  expect(company.status).toBe(200);
});
afterAll(() => setToday('2026-12-18'));

const run = async (key: string) => {
  const r = await runJob(jobOf(key)!);
  expect(r).toMatchObject({ ran: true, status: 'SUCCESS' });
  return r.summary as Record<string, unknown>;
};
interface Notification {
  id: string;
  kind: string;
  batch_id: string | null;
}
const notifications = async (batchId: string, who: RoleKey = 'super') =>
  ((await t.as(who).get('/notifications?limit=100')).body.data as Notification[]).filter((n) => n.batch_id === batchId);

describe('from a configured course to its batches', () => {
  it('a batch takes the Annexure configured for its course', async () => {
    const ids = await makeCourse(t);
    const batch = { program_id: ids.programId, course_id: ids.courseId, name: 'No Annexure given', batch_quantity: 10, start_date: '2027-01-01', end_date: '2027-03-31' };
    const none = await t.as('super').post('/batches', batch);
    expect(none.status).toBe(422);
    expect(none.body.error.details).toEqual([expect.objectContaining({ field: 'body.annexure_type_id' })]);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2');
    const r = await t.as('super').post('/batches', batch);
    expect(r.status).toBe(201);
    expect(r.body.data.annexure_type_id).toBe(a2);
    const course = (await t.as('super').get(`/courses/${ids.courseId}`)).body.data;
    expect(course.annexures).toEqual([{ id: a2, name: 'Annexure 2' }]);
    /* With fees for both Annexures it is a choice, so a person makes it. */
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    expect((await t.as('super').post('/batches', { ...batch, name: 'Two to choose from' })).status).toBe(422);
  });

  it('an approved batch starts its milestones the moment the fee of its course is activated', async () => {
    const ids = await makeCourse(t);
    const batchId = await makeBatch(t, ids, 'ANNEXURE_1');
    const waiting = await t.as('super').post(`/batches/${batchId}/approve`);
    expect(waiting.body.data.financial.initialized).toBe(false);
    expect(await milestonesOf(t, batchId)).toEqual([]);
    const draft = await t.as('super').post('/financial-configs', { course_id: ids.courseId, annexure_type_id: a1, fee_per_student: '10000.00', fee_includes_gst: false, gst_rate: '18', effective_from: '2026-11-13' });
    const on = await t.as('super').post(`/financial-configs/${draft.body.data.id}/activate`, {});
    expect(on.body.message).toBe('Configuration activated. 1 waiting batch started its milestones.');
    expect((await milestonesOf(t, batchId)).map((m) => m.code)).toEqual(['M1', 'M2', 'M3']);
  });

  it('a batch from the API without an Annexure gets it when the course is configured', async () => {
    const ids = await makeCourse(t);
    const b = (await t.db.query<{ id: string }>(
      `INSERT INTO batches (program_id, course_id, name, batch_quantity, start_date, end_date, source, external_id) VALUES ($1, $2, 'From the API', 20, '2027-01-01', '2027-03-31', 'API', 'X-1') RETURNING id`,
      [ids.programId, ids.courseId],
    )).rows[0]!.id;
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    expect((await t.as('super').get(`/batches/${b}`)).body.data).toMatchObject({ annexure_type_id: a1, status: 'DRAFT' });
  });
});

describe('the invoice schedule of an Annexure', () => {
  const setOf = async (annexureTypeId: string) =>
    ((await t.as('super').get(`/milestone-configs?annexure_type_id=${annexureTypeId}&status=ACTIVE`)).body.data as { id: string; version: number; effective_from: string; effective_to: string | null }[])
      .sort((x, y) => y.version - x.version)[0]!;
  const by = (sequence: number, date_method: string, date_value: string | null = null) => ({ sequence, date_method, date_value });

  it('is refused when it cannot work', async () => {
    const set = await setOf(a2);
    const send = (items: object[], who: RoleKey = 'super') => t.as(who).post(`/milestone-configs/${set.id}/schedule`, { effective_from: '2027-01-01', items });
    const rest = [by(2, 'DAYS_AFTER_PREVIOUS', '30'), by(3, 'DAYS_AFTER_PREVIOUS', '15'), by(4, 'DAYS_AFTER_PREVIOUS', '60')];
    expect(JSON.stringify((await send([by(1, 'DAYS_AFTER_PREVIOUS', '5'), ...rest])).body)).toMatch(/no invoice before the first one/);
    expect(JSON.stringify((await send([by(1, 'START_DATE'), by(2, 'DAYS_AFTER_PREVIOUS', '-1'), ...rest.slice(1)])).body)).toMatch(/cannot be negative/);
    expect((await send([by(1, 'START_DATE'), by(2, 'DAYS_AFTER_PREVIOUS'), ...rest.slice(1)])).status).toBe(422);
    expect(JSON.stringify((await send([by(1, 'START_DATE')])).body)).toMatch(/every milestone/);
    expect((await send([by(1, 'START_DATE'), ...rest], 'user')).status).toBe(403);
    expect((await setOf(a2)).id).toBe(set.id);
  });

  it('becomes a new version in one step; batches that started keep theirs; a correction on the same day replaces it', async () => {
    const started = (await approvedBatch(t, 'ANNEXURE_2')).batchId;
    const before = await milestonesOf(t, started);
    const first = await setOf(a2);
    const items = [by(1, 'DAYS_FROM_START', '10'), by(2, 'DAYS_AFTER_PREVIOUS', '30'), by(3, 'DAYS_AFTER_PREVIOUS', '15'), by(4, 'DAYS_AFTER_PREVIOUS', '60')];
    const r = await t.as('super').post(`/milestone-configs/${first.id}/schedule`, { effective_from: '2027-01-01', items });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ version: first.version + 1, status: 'ACTIVE', effective_from: '2027-01-01' });
    expect(r.body.data.items.map((i: { name: string; percentage: string; date_method: string }) => [i.name, i.percentage, i.date_method])).toEqual([
      ['Mid-Course', '40.00', 'DAYS_FROM_START'], ['Course Completion', '30.00', 'DAYS_AFTER_PREVIOUS'], ['Assessment', '20.00', 'DAYS_AFTER_PREVIOUS'], ['Job / Placement', '10.00', 'DAYS_AFTER_PREVIOUS'],
    ]);
    const old = (await t.as('super').get(`/milestone-configs/${first.id}`)).body.data;
    expect(old).toMatchObject({ status: 'ACTIVE', effective_to: '2026-12-31' });
    expect((await milestonesOf(t, started)).map((m) => m.expected_date)).toEqual(before.map((m) => m.expected_date));

    const again = await t.as('super').post(`/milestone-configs/${r.body.data.id}/schedule`, { effective_from: '2027-01-01', items: [by(1, 'DAYS_FROM_START', '7'), ...items.slice(1)] });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((await t.as('super').get(`/milestone-configs/${r.body.data.id}`)).body.data.status).toBe('INACTIVE');
    const planned = await milestonesOf(t, (await approvedBatch(t, 'ANNEXURE_2')).batchId);
    /* 01 Jan + 7, then + 30, + 15, + 60 until the invoices fix the dates. */
    expect(planned.map((m) => m.expected_date)).toEqual(['2027-01-08', '2027-02-07', '2027-02-22', '2027-04-23']);
    expect(planned[1]!.blockers).toContain('Waits for the invoice of M1');
  });

  it('replaces every version that would only have started later, also one that covered a few days in between', async () => {
    const type = (await t.as('super').post('/annexure-types', { name: 'Moved to and fro' })).body.data.id as string;
    const items = [{ sequence: 1, code: 'M1', name: 'All', percentage: '100', eligibility_type: 'COMMENCEMENT', eligibility_condition: 'Start', date_method: 'START_DATE' }];
    const draft = await t.as('super').post('/milestone-configs', { annexure_type_id: type, name: 'Terms', effective_from: '2026-12-24', items });
    expect(draft.status, JSON.stringify(draft.body)).toBe(201);
    let id = draft.body.data.id as string;
    expect((await t.as('super').post(`/milestone-configs/${id}/activate`, {})).status).toBe(200);
    for (const effective_from of ['2026-12-15', '2026-12-16', '2026-12-14']) {
      const r = await t.as('super').post(`/milestone-configs/${id}/schedule`, { effective_from, items: [{ sequence: 1, date_method: 'START_DATE', date_value: null }] });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      id = r.body.data.id;
    }
    const active = (await t.as('super').get(`/milestone-configs?annexure_type_id=${type}&status=ACTIVE`)).body.data as { version: number; effective_from: string; effective_to: string | null }[];
    expect(active.map((s) => [s.version, s.effective_from, s.effective_to])).toEqual([[4, '2026-12-14', null]]);
  });

  it('is refused for a version a course fee names, which would leave its batches without milestones', async () => {
    const set = await setOf(a2);
    const ids = await makeCourse(t, { courseName: 'Pinned course' });
    const fee = await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2', { milestone_config_set_id: set.id, effective_from: '2027-01-01' });
    const r = await t.as('super').post(`/milestone-configs/${set.id}/schedule`, { effective_from: '2027-06-01', items: [by(1, 'START_DATE'), by(2, 'END_DATE'), by(3, 'END_DATE'), by(4, 'END_DATE')] });
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/Pinned course names exactly this version/);
    await t.as('super').post(`/financial-configs/${fee}/deactivate`, { reason: 'Test' });
  });
});

describe('the invoices of a schedule', () => {
  it('are never issued by the jobs; the next one counts from the day the one before it was really issued', async () => {
    expect((await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5' })).status).toBe(201);
    const { batchId } = await approvedBatch(t, 'ANNEXURE_2');
    const on = async (date: string) => {
      setToday(date);
      for (const job of JOBS) await run(job.key);
    };
    /* Due on 8 January; an Annexure that had automatic invoices switched on before they were removed issues nothing. */
    await t.db.query("UPDATE annexure_types SET auto_invoice = true, invoice_mail_to = '[\"accounts@example.test\"]'");
    await on('2027-01-10');
    const [m1] = await milestonesOf(t, batchId);
    expect(m1).toMatchObject({ status: 'DUE', can_generate: true });
    expect((await t.db.query('SELECT 1 FROM invoices WHERE batch_id = $1', [batchId])).rows).toEqual([]);
    const issued = await t.as('user').post(`/batch-milestones/${m1!.id}/invoices`, {});
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    expect(issued.body.data).toMatchObject({ created_by_name: 'Test user', invoice_date: '2027-01-10' });
    /* The second is 30 days after the first invoice, not after the day it was planned for. */
    expect((await milestonesOf(t, batchId))[1]).toMatchObject({ expected_date: '2027-02-09' });
    await on('2027-02-09');
    expect((await t.db.query('SELECT 1 FROM invoices WHERE batch_id = $1', [batchId])).rows).toHaveLength(1);
    expect((await t.db.query('SELECT 1 FROM invoice_mails')).rows).toEqual([]);
    setToday('2026-12-18');
  });

  it('are not set to go by themselves, by mail or with reminders any more', async () => {
    for (const body of [{ auto_invoice: true }, { invoice_mail_to: ['accounts@example.test'] }, { reminder_days: 5 }]) expect((await t.as('super').patch(`/annexure-types/${a1}`, body)).status).toBe(422);
    expect(Object.keys((await t.as('super').get('/annexure-types')).body.data[0])).not.toEqual(expect.arrayContaining(['auto_invoice']));
  });
});

describe('notifications', () => {
  it('are read by each user for themselves, and shown only to whom they concern', async () => {
    /* Those written before the reminders were removed are not shown; those about courses are. */
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    await t.db.query(
      `INSERT INTO notifications (kind, key, title, body, audience, batch_id) VALUES
         ('BATCH_STARTED', 'k1', 'Started', '', 'batches.view', $1), ('STUDENTS_CHANGED', 'k2', 'Changed', '', 'invoices.view', $1),
         ('MILESTONE_DUE', 'k3', 'Due', '', 'invoices.view', $1), ('PAYMENT_OVERDUE', 'k4', 'Late', '', 'payments.view', $1)`,
      [batchId],
    );
    expect((await notifications(batchId)).map((n) => n.kind).sort()).toEqual(['BATCH_STARTED', 'STUDENTS_CHANGED']);
    const all = (await t.as('super').get('/notifications?unread=true&limit=100')).body;
    expect(all.meta.unread).toBeGreaterThan(1);
    const marked = await t.as('super').post('/notifications/read', { ids: [all.data[0].id] });
    expect(marked.body.data).toEqual({ marked: 1, unread: all.meta.unread - 1 });
    expect((await t.as('admin').get('/notifications/unread')).body.data.unread).toBe(all.meta.unread);
    expect((await t.as('super').post('/notifications/read', {})).body.data.unread).toBe(0);
    expect((await t.as('super').get('/notifications/unread')).body.data.unread).toBe(0);
  });
});
