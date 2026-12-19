import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { jobOf, runJob } from '../src/jobs/jobs';
import { setToday } from '../src/lib/dates';
import { replaceMailer, type Mail } from '../src/lib/mailer';
import { annexureId, approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, milestonesOf, type RoleKey, needVerifications, type TestContext } from './helpers/app';

/*
 * What runs by itself from the moment a course has its Annexure: the batches start, the schedule counts from invoice to
 * invoice, the invoices are issued and mailed to the configured addresses, and people are told. No real mail is ever sent here.
 */
let t: TestContext;
let a1: string;
let a2: string;
const outbox: Mail[] = [];
let refuse: string | null = null;

beforeAll(async () => {
  t = await createTestContext();
  await needVerifications(t);
  a1 = await annexureId(t.db, 'ANNEXURE_1');
  a2 = await annexureId(t.db, 'ANNEXURE_2');
  const company = await t.as('super').post('/company-profiles', {
    name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A',
    bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch',
  });
  expect(company.status).toBe(201);
});
beforeEach(() => {
  outbox.length = 0;
  refuse = null;
  replaceMailer(async (m) => {
    if (refuse) throw new Error(refuse);
    outbox.push(m);
  });
});
afterAll(() => {
  setToday('2026-12-18');
  replaceMailer(null);
});

const run = async (key: string) => {
  const r = await runJob(jobOf(key)!);
  expect(r).toMatchObject({ ran: true, status: 'SUCCESS' });
  return r.summary as Record<string, unknown>;
};
/* A day as the scheduler sees it. */
const day = async (date: string) => {
  setToday(date);
  await run('milestone-refresh');
  return run('auto-invoice');
};
const annexure = async (id: string, body: object) => {
  const r = await t.as('super').patch(`/annexure-types/${id}`, body);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data as Record<string, unknown>;
};
const verified = async (batchId: string, kind: string, event_date: string) => {
  const v = await t.as('user').post(`/batches/${batchId}/verifications`, { kind, event_date });
  expect(v.status, JSON.stringify(v.body)).toBe(201);
  expect((await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {})).status).toBe(200);
};
interface Notification {
  id: string;
  kind: string;
  title: string;
  body: string;
  batch_id: string | null;
  invoice_id: string | null;
  is_read: boolean;
}
const notifications = async (batchId: string, who: RoleKey = 'super') =>
  ((await t.as(who).get('/notifications?limit=100')).body.data as Notification[]).filter((n) => n.batch_id === batchId);
const invoicesOf = async (batchId: string) =>
  (await t.db.query<{ id: string; invoice_number: string; milestone_code: string; auto_issued: boolean; created_by: string | null; invoice_date: string }>(
    'SELECT id, invoice_number, milestone_code, auto_issued, created_by, invoice_date FROM invoices WHERE batch_id = $1 ORDER BY created_at', [batchId])).rows;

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

describe('automatic invoices', () => {
  it('are off until the Annexure has them switched on, and say how many are ready', async () => {
    await approvedBatch(t, 'ANNEXURE_2');
    const list = await t.as('super').get('/annexure-types');
    expect(list.body.meta).toEqual({ mail_configured: true });
    expect(list.body.data[1]).toMatchObject({ auto_invoice: false, invoice_mail_to: [], reminder_days: 7, ready_milestones: 0 });
    expect(await run('auto-invoice')).toEqual({ ready: 0, issued: 0, failed: 0 });
    expect((await t.as('user').patch(`/annexure-types/${a2}`, { auto_invoice: true })).status).toBe(403);
    expect((await t.as('super').patch(`/annexure-types/${a2}`, { invoice_mail_to: ['not an address'] })).status).toBe(422);
    expect((await t.as('super').patch(`/annexure-types/${a2}`, { reminder_days: 200 })).status).toBe(422);
  });

  it('follow the schedule from invoice to invoice, are mailed to the configured addresses only, and tell people', async () => {
    const ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2');
    const client = await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5' });
    expect(client.status, JSON.stringify(client.body)).toBe(201);
    const batchId = await makeBatch(t, ids, 'ANNEXURE_2', { client_id: client.body.data.id });
    await t.as('super').post(`/batches/${batchId}/approve`);
    expect(await annexure(a2, { auto_invoice: true, invoice_mail_to: ['Accounts@Example.test', 'head@example.test', 'accounts@example.test'] }))
      .toMatchObject({ auto_invoice: true, invoice_mail_to: ['accounts@example.test', 'head@example.test'] });

    /* Due on 8 January, but not verified: nobody is invoiced for what is not confirmed. */
    await day('2027-01-08');
    expect(await invoicesOf(batchId)).toEqual([]);
    await verified(batchId, 'MID_COURSE', '2027-01-08');
    await day('2027-01-10');
    const [first] = await invoicesOf(batchId);
    expect(first).toMatchObject({ milestone_code: 'M1', auto_issued: true, created_by: null, invoice_date: '2027-01-10' });

    /* The second is 30 days after the first invoice, not after the day it was planned for. */
    expect((await milestonesOf(t, batchId))[1]).toMatchObject({ expected_date: '2027-02-09' });

    expect(await run('invoice-mail')).toMatchObject({ sent: 1, failed: 0 });
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.to).toEqual(['accounts@example.test', 'head@example.test']);
    expect(outbox[0]!.subject).toContain(first!.invoice_number);
    expect(outbox[0]!.attachments[0]!.content.subarray(0, 4).toString()).toBe('%PDF');
    expect(outbox[0]!.text).toMatch(/Total amount: Rs\. /);
    await run('invoice-mail');
    expect(outbox).toHaveLength(1);

    const one = (await t.as('super').get(`/invoices/${first!.id}`)).body.data;
    expect(one).toMatchObject({ auto_issued: true, created_by_name: null });
    expect(one.mails).toEqual([expect.objectContaining({ status: 'SENT', automatic: true, recipients: ['accounts@example.test', 'head@example.test'] })]);
    const said = (await notifications(batchId)).find((n) => n.kind === 'INVOICE_ISSUED')!;
    expect(said).toMatchObject({ title: `Invoice ${first!.invoice_number} was issued automatically`, invoice_id: first!.id });
    const log = await t.db.query<{ user_name: string; action: string }>("SELECT action, user_name FROM audit_logs WHERE entity = 'invoice' AND record_id = $1 ORDER BY id", [first!.id]);
    expect(log.rows).toEqual([{ action: 'invoice.generate', user_name: 'System' }, { action: 'invoice.mailed', user_name: 'System' }]);

    setToday('2027-01-20');
    await verified(batchId, 'COMPLETION', '2027-01-20');
    await day('2027-02-08');
    expect(await invoicesOf(batchId)).toHaveLength(1);
    await day('2027-02-09');
    expect((await invoicesOf(batchId)).map((i) => i.milestone_code)).toEqual(['M1', 'M2']);
    await day('2027-02-09');
    expect(await invoicesOf(batchId)).toHaveLength(2);

    /* A cancelled invoice is not replaced by itself, and its mail does not leave any more. */
    const second = (await invoicesOf(batchId))[1]!;
    outbox.length = 0;
    expect((await t.as('admin').post(`/invoices/${second.id}/cancel`, { reason: 'Wrong quantity' })).status).toBe(200);
    await run('invoice-mail');
    expect(outbox).toEqual([]);
    expect((await t.as('super').get(`/invoices/${second.id}`)).body.data.mails[0].status).toBe('SKIPPED');
    expect(await day('2027-02-10')).toMatchObject({ ready: 0, issued: 0 });
    expect(await invoicesOf(batchId)).toHaveLength(2);
    setToday('2026-12-18');
  });

  it('say once why one could not be issued, and try again', async () => {
    const ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2');
    const batchId = await makeBatch(t, ids, 'ANNEXURE_2');
    await t.as('super').post(`/batches/${batchId}/approve`);
    setToday('2027-01-08');
    await verified(batchId, 'MID_COURSE', '2027-01-08');
    const client = (await t.as('super').get('/clients')).body.data[0].id as string;
    expect((await t.as('super').patch(`/batches/${batchId}`, { client_id: client, reason: 'Client chosen' })).status).toBe(200);
    await t.db.query('UPDATE clients SET is_active = false, is_default = false WHERE id = $1', [client]);
    expect(await day('2027-01-09')).toMatchObject({ issued: 0, failed: 1 });
    await day('2027-01-09');
    const failed = (await notifications(batchId)).filter((n) => n.kind === 'INVOICE_FAILED');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.body).toBe('The client of this batch is switched off.');
    /* Put right: the next run issues it and the failure is no longer shown. */
    await t.db.query('UPDATE clients SET is_active = true, is_default = true WHERE id = $1', [client]);
    expect(await run('auto-invoice')).toMatchObject({ issued: 1, failed: 0 });
    expect((await notifications(batchId)).filter((n) => n.kind === 'INVOICE_FAILED')).toEqual([]);
    setToday('2026-12-18');
  });
});

describe('the mail with an invoice', () => {
  let invoiceId: string;
  beforeAll(async () => {
    invoiceId = (await t.db.query<{ id: string }>("SELECT id FROM invoices WHERE status = 'ISSUED' ORDER BY created_at DESC LIMIT 1")).rows[0]!.id;
  });
  const mails = async () => (await t.as('super').get(`/invoices/${invoiceId}`)).body.data.mails as { status: string; attempts: number; last_error: string | null; automatic: boolean }[];
  const soon = () => t.db.query("UPDATE invoice_mails SET next_attempt_at = now() WHERE status = 'PENDING'");

  it('waits while no mail server is set up', async () => {
    replaceMailer(null);
    expect(await run('invoice-mail')).toMatchObject({ configured: false, waiting: 1 });
    expect((await mails())[0]).toMatchObject({ status: 'PENDING', attempts: 0 });
    const r = await t.as('super').post(`/invoices/${invoiceId}/mail`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/No mail server/);
  });

  it('is tried again after a failure, then given up with a notification, and can be sent by hand', async () => {
    refuse = 'Mailbox unavailable';
    expect(await run('invoice-mail')).toMatchObject({ sent: 0, failed: 1 });
    expect((await mails())[0]).toMatchObject({ status: 'PENDING', attempts: 1, last_error: 'Mailbox unavailable' });
    expect(await run('invoice-mail')).toMatchObject({ sent: 0, failed: 0 });
    for (let i = 0; i < 5; i++) {
      await soon();
      await run('invoice-mail');
    }
    expect((await mails())[0]).toMatchObject({ status: 'FAILED', attempts: 6 });
    const told = async () => ((await t.as('super').get('/notifications?limit=100')).body.data as Notification[]).filter((n) => n.kind === 'MAIL_FAILED');
    expect(await told()).toHaveLength(1);

    refuse = null;
    expect((await t.as('payment').post(`/invoices/${invoiceId}/mail`)).status).toBe(403);
    expect((await t.as('user').post(`/invoices/${invoiceId}/mail`)).body.message).toBe('The invoice is being mailed to accounts@example.test, head@example.test');
    expect((await t.as('user').post(`/invoices/${invoiceId}/mail`)).status).toBe(409);
    await run('invoice-mail');
    expect(outbox).toHaveLength(1);
    expect((await mails())[0]).toMatchObject({ status: 'SENT', automatic: false });
    expect(await told()).toEqual([]);
  });

  it('is not sent without an address', async () => {
    await annexure(a2, { invoice_mail_to: [] });
    const r = await t.as('super').post(`/invoices/${invoiceId}/mail`);
    expect(r.status).toBe(409);
    expect(r.body.message).toMatch(/No mail address is set for Annexure 2/);
  });
});

describe('reminders', () => {
  it('come once before a milestone, when it is due, and when a payment is late, with what is still needed', async () => {
    await annexure(a2, { auto_invoice: false, reminder_days: 5 });
    const ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2');
    const client = (await t.as('super').get('/clients')).body.data[0].id as string;
    const batchId = await makeBatch(t, ids, 'ANNEXURE_2', { client_id: client });
    await t.as('super').post(`/batches/${batchId}/approve`);
    const kinds = async () => (await notifications(batchId)).map((n) => n.kind);
    const on = async (date: string) => {
      setToday(date);
      await run('milestone-refresh');
      await run('reminders');
      await run('reminders');
    };
    await on('2027-01-02');
    expect(await kinds()).toEqual([]);
    await on('2027-01-03');
    expect(await kinds()).toEqual(['MILESTONE_UPCOMING']);
    expect((await notifications(batchId))[0]).toMatchObject({ title: expect.stringMatching(/^M1 of Batch \d+ comes up on 08\/01\/2027$/), body: expect.stringMatching(/Still needed: /) });
    /* Once it is due, the first reminder is out of date and the new one takes its place. */
    await on('2027-01-08');
    expect(await kinds()).toEqual(['MILESTONE_DUE']);
    await verified(batchId, 'MID_COURSE', '2027-01-08');
    const m1 = (await milestonesOf(t, batchId))[0]!;
    const inv = await t.as('user').post(`/batch-milestones/${m1.id}/invoices`);
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(await kinds()).toEqual([]);
    await on('2027-06-01');
    expect(await kinds()).toContain('PAYMENT_OVERDUE');
    setToday('2026-12-18');
  });

  it('are not made for an Annexure without them', async () => {
    await annexure(a1, { reminder_days: null });
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    setToday('2027-01-01');
    await run('milestone-refresh');
    await run('reminders');
    expect(await notifications(batchId)).toEqual([]);
    setToday('2026-12-18');
  });

  it('are read by each user for themselves, and shown only to whom they concern', async () => {
    setToday('2027-06-01');
    const all = (await t.as('super').get('/notifications?unread=true&limit=100')).body;
    expect(all.meta.unread).toBeGreaterThan(1);
    const marked = await t.as('super').post('/notifications/read', { ids: [all.data[0].id] });
    expect(marked.body.data).toEqual({ marked: 1, unread: all.meta.unread - 1 });
    expect((await t.as('admin').get('/notifications/unread')).body.data.unread).toBe(all.meta.unread);
    expect((await t.as('super').post('/notifications/read', {})).body.data.unread).toBe(0);
    expect((await t.as('super').get('/notifications/unread')).body.data.unread).toBe(0);
    /* A viewer cannot act on a failed invoice or mail, so is not told of them. */
    const seen = (await t.as('management').get('/notifications?limit=100')).body.data as Notification[];
    expect(seen.every((n) => !['INVOICE_FAILED', 'MAIL_FAILED'].includes(n.kind))).toBe(true);
    setToday('2026-12-18');
  });
});
