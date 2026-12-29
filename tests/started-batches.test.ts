import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STANDARD_RULES } from '../src/domain/invoicing/standard';
import { jobOf, runJob } from '../src/jobs/jobs';
import { setToday } from '../src/lib/dates';
import { annexureId, createTestContext, makeBatch, makeCourse, makeFinancialConfig, milestonesOf, type TestContext } from './helpers/app';

/*
 * From "Start batch" in IPP to milestones here. The other system is a small server of this test that answers as
 * docs/IPP_REQUIREMENT_STARTED_BATCHES.md describes; all its values are made up.
 */
const KEY = 'test-only-key-0123456789-0123456789';
let t: TestContext;
let server: http.Server;
let configId: string;
let started: object[] = [];

interface Course {
  id: string;
  code: string;
  name: string;
}
const course = (n: number, name = `Course of IPP ${n}`): Course => ({ id: `b1c7a4d2-58f5-4e0b-8c53-0000000000${String(n).padStart(2, '0')}`, code: `TECH_${n}`, name });
const batch = (n: number, c: Course | null, over: object = {}) => ({
  id: `3f0d2c5e-7f3a-4a52-9f0e-0000000000${String(n).padStart(2, '0')}`,
  code: `IPP-B-${String(n).padStart(4, '0')}`,
  name: `IPP batch ${n}`,
  status: 'ONGOING',
  program: { code: 'IPP', name: 'Internship Program' },
  course: c,
  centre: { id: 'a7e0c9f4-0c1b-4a53-bb0a-3f1f5f0f9e21', code: 'NC-1', name: 'Sample Centre' },
  district: { id: 'c2b3f7aa-92c0-4a7e-8f53-7d0b0b1c4d31', name: 'Sample District' },
  size: 30,
  students: 28,
  start_date: '2027-01-01',
  end_date: '2027-03-31',
  started_at: '2026-12-30T05:40:12.000Z',
  ended_at: null,
  updated_at: '2026-12-30T05:40:12.000Z',
  ...over,
});

const MAPPING = {
  external_id: 'id', batch_code: 'code', name: 'name', program_code: 'program.code', program_name: 'program.name',
  course_external_id: 'course.id', course_code: 'course.code', course_name: 'course.name',
  centre_external_id: 'centre.id', centre_code: 'centre.code', centre_name: 'centre.name', district_name: 'district.name',
  batch_quantity: 'size', approved_quantity: 'students', start_date: 'start_date', end_date: 'end_date', started_at: 'started_at', ended_at: 'ended_at',
};

beforeAll(async () => {
  t = await createTestContext();
  server = http.createServer((req, res) => {
    const ok = req.headers.authorization === `Bearer ${KEY}` && req.url?.startsWith('/api/v1/ipp/integrations/invoicing/batches');
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok ? { success: true, status: 200, message: 'Data retrieved successfully', data: started, meta: { total: started.length } } : { success: false, status: 401, data: null }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const body = {
    name: 'IPP', base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, endpoint: '/api/v1/ipp/integrations/invoicing/batches',
    auth_type: 'BEARER', credentials: { token: KEY }, records_path: 'data', field_mapping: MAPPING, sync_frequency_minutes: 1, auto_start: true, is_enabled: true,
  };
  const { started_at: _s, ...without } = MAPPING;
  expect((await t.as('super').post('/api-configs', { ...body, field_mapping: without })).status).toBe(422);
  const r = await t.as('super').post('/api-configs', body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.data).toMatchObject({ auto_start: true, sync_frequency_minutes: 1 });
  configId = r.body.data.id;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const sync = async () => {
  const r = await t.as('admin').post(`/api-configs/${configId}/sync`);
  expect(r.body.data.status, JSON.stringify(r.body.data)).not.toBe('FAILED');
  return r.body.data as { created: number; updated: number; unchanged: number; conflicts: number; errors: { message: string }[] };
};
interface Waiting {
  id: string;
  name: string;
  external_code: string;
  centre_name: string;
  course_id: string | null;
  needs: { code: string; text: string }[];
}
const lobby = async () => (await t.as('super').get('/lobby?state=WAITING&limit=200')).body.data as Waiting[];
const inLobby = async (name: string) => (await lobby()).find((b) => b.name === name);
const byName = async (name: string) => (await t.db.query<{ id: string; status: string; course_id: string | null; end_date: string }>('SELECT * FROM batches WHERE name = $1', [name])).rows[0]!;
/* Each started batch is configured on its own (OPEN_QUESTIONS Q-65). */
const configure = (id: string, as: 'super' | 'user' = 'super') => t.as(as).post(`/lobby/${id}/configure`, {});
const starts = async (name: string) => {
  const r = await configure((await byName(name)).id);
  expect(r.body.message).toBe(`IPP-B-${name.replace(/\D/g, '').padStart(4, '0')} · ${name} is configured and has started its milestones.`);
};
/* What its invoices print: entered by a person, the other system does not have it. */
const references = (batchId: string) =>
  t.db.query("UPDATE batches SET engagement_order = 'TEST/WO/1', client_po_number = 'TEST/PO/1', client_po_date = '2026-12-01' WHERE id = $1", [batchId]);
const told = async (batchId: string) =>
  ((await t.as('super').get('/notifications?limit=100')).body.data as { kind: string; batch_id: string; title: string; body: string }[]).filter((n) => n.batch_id === batchId);

describe('a batch that has started in IPP', () => {
  it('appears by itself with its course, and waits in the lobby until the course is configured', async () => {
    started = [batch(1, course(1))];
    expect(await sync()).toMatchObject({ created: 1, errors: [] });
    const b = (await inLobby('IPP batch 1'))!;
    expect(b).toMatchObject({ external_code: 'IPP-B-0001', centre_name: 'Sample Centre', district_name: 'Sample District', batch_quantity: 30, approved_quantity: 28, start_date: '2027-01-01', end_date: '2027-03-31', course_name: 'Course of IPP 1', program_name: 'Internship Program' });
    expect(b.needs.map((n) => n.code)).toEqual(['ANNEXURE']);
    expect((await t.as('super').get('/lobby/count')).body.data).toEqual({ waiting: 1, configured: 0 });
    expect((await t.as('super').get('/centres')).body.data).toEqual([expect.objectContaining({ name: 'Sample Centre', code: 'NC-1', district_name: 'Sample District', source: 'API', batches: 1 })]);
    const n = await told(b.id);
    expect(n).toEqual([expect.objectContaining({ kind: 'BATCH_WAITING', title: 'IPP-B-0001 · IPP batch 1 has started and waits in the lobby' })]);
    expect(n[0]!.body).toContain('Course of IPP 1, Sample Centre, 01/01/2027 to 31/03/2027');
    /* Asked again, nothing is made twice. */
    expect(await sync()).toMatchObject({ created: 0, updated: 0, unchanged: 1 });
    expect(await told(b.id)).toHaveLength(1);
  });

  it('starts its milestones at once when it is configured, invoiced on the students it has', async () => {
    const b = (await inLobby('IPP batch 1'))!;
    const draft = await t.as('super').post('/financial-configs', { course_id: b.course_id, annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'), fee_per_student: '10000.00', fee_includes_gst: false, gst_rate: '18', effective_from: '2026-11-13' });
    const r = await t.as('super').post(`/financial-configs/${draft.body.data.id}/activate`, {});
    expect(r.body.message).toBe('Configuration activated');
    expect((await inLobby('IPP batch 1'))!.needs.map((n) => n.code)).toEqual(['CONFIGURE']);
    await starts('IPP batch 1');
    expect(await inLobby('IPP batch 1')).toBeUndefined();
    /* From then on it is listed as configured, by the person who did it. */
    expect((await t.as('super').get('/lobby?state=CONFIGURED')).body.data).toEqual([expect.objectContaining({ id: b.id, state: 'CONFIGURED', needs: [], external_code: 'IPP-B-0001', configured: expect.objectContaining({ by: 'Test super' }) })]);
    expect((await t.as('super').get('/invoicing/batches?search=ipp-b-0001')).body.data).toEqual([expect.objectContaining({ id: b.id, name: b.name, external_code: 'IPP-B-0001', external_started_at: expect.any(String) })]);
    const m = await milestonesOf(t, b.id);
    expect(m.map((x) => [x.code, x.percentage, x.expected_date, x.invoice_quantity])).toEqual([['M1', '50.00', '2027-01-01', 28], ['M2', '40.00', '2027-03-31', 28], ['M3', '10.00', '2027-06-29', 28]]);
    expect((await told(b.id)).map((n) => n.kind)).toEqual(['BATCH_STARTED']);
    const log = (await t.db.query<{ user_name: string; reason: string }>("SELECT user_name, reason FROM audit_logs WHERE action = 'batch.approve' AND record_id = $1", [b.id])).rows[0]!;
    expect(log.user_name).toBe('System');
    expect(log.reason).toMatch(/Started in the other system on 2026-12-30T05:40:12.000Z/);
  });

  it('waits for its own configuration also when its course has a fee', async () => {
    started.push(batch(2, course(1)));
    await sync();
    expect((await byName('IPP batch 2')).status).toBe('DRAFT');
    await starts('IPP batch 2');
    const b = await byName('IPP batch 2');
    expect(b.status).toBe('APPROVED');
    expect(await milestonesOf(t, b.id)).toHaveLength(3);
  });

  it('takes every change of the number of students over from there, logs it, and lets nobody type another one here', async () => {
    const b = await byName('IPP batch 2');
    const [m1, m2, m3] = (await milestonesOf(t, b.id)) as unknown as { id: string }[];
    expect((await t.as('super').get(`/batches/${b.id}`)).body.data).toMatchObject({ approved_quantity: 28, students_from: 'IPP' });
    const typed = await t.as('super').patch(`/batches/${b.id}`, { approved_quantity: 20, reason: 'Typed here' });
    expect(typed.status).toBe(422);
    expect(JSON.stringify(typed.body)).toContain('The number of students is kept in IPP');
    expect((await t.as('super').patch(`/batches/${b.id}`, { approved_quantity: 28, remarks: 'Same number', reason: 'Remark added' })).status).toBe(200);
    /* A count a user set for one invoice stays theirs. */
    expect((await t.as('user').patch(`/batch-milestones/${m2!.id}/invoice-quantity`, { quantity: 26, reason: 'Two left early' })).status).toBe(200);

    const before = started;
    started = started.map((x) => ((x as { name: string }).name === 'IPP batch 2' ? { ...x, students: 27 } : x));
    expect(await sync()).toMatchObject({ updated: 1, conflicts: 0 });
    expect((await milestonesOf(t, b.id)).map((m) => m.invoice_quantity)).toEqual([27, 26, 27]);
    const log = (await t.as('user').get(`/batch-milestones/${m1!.id}/quantity-history`)).body.data;
    expect(log).toEqual([expect.objectContaining({ previous_quantity: 28, new_quantity: 27, previous_total: '165200.00', new_total: '159300.00', changed_by_name: 'System', reason: 'The number of students changed in IPP' })]);
    expect((await t.as('user').get(`/batch-milestones/${m3!.id}/quantity-history`)).body.data).toHaveLength(1);
    expect((await t.as('user').get(`/batch-milestones/${m2!.id}/quantity-history`)).body.data.map((q: { changed_by_name: string }) => q.changed_by_name)).toEqual(['Test user']);
    expect((await told(b.id)).map((n) => n.title)).toContain('IPP-B-0002 · IPP batch 2 now has 27 students (28 before)');
    expect((await t.as('super').get('/reports/quantity-modifications')).body.data.map((r: { changed_by: string }) => r.changed_by).sort()).toEqual(['System', 'System', 'Test user']);
    /* Asked again, nothing more; no number or none at all never counts as "everybody". */
    expect(await sync()).toMatchObject({ updated: 0 });
    started = before;
    await sync();
    expect((await milestonesOf(t, b.id)).map((m) => m.invoice_quantity)).toEqual([28, 26, 28]);
  });

  it('waits when the number of students is missing, instead of invoicing every place', async () => {
    const before = started;
    started = [...started, batch(40, course(1), { students: 0 })];
    await sync();
    await configure((await byName('IPP batch 40')).id);
    expect((await inLobby('IPP batch 40'))!.needs).toEqual([{ code: 'STUDENTS', text: 'IPP has not given the number of students yet' }]);
    started = [...before, batch(40, course(1), { students: 12 })];
    await sync();
    const b = await byName('IPP batch 40');
    expect(b.status).toBe('APPROVED');
    expect((await milestonesOf(t, b.id)).map((m) => m.invoice_quantity)).toEqual([12, 12, 12]);
  });

  it('tells of an end date changed there before the end, and changes nothing by itself', async () => {
    const b = await byName('IPP batch 1');
    started[0] = batch(1, course(1), { end_date: '2027-04-05' });
    expect(await sync()).toMatchObject({ conflicts: 1 });
    expect((await byName('IPP batch 1')).end_date).toBe('2027-03-31');
    expect((await told(b.id)).map((n) => n.title)).toContain('The end date of IPP-B-0001 · IPP batch 1 is different in the other system');
    await sync();
    expect((await told(b.id)).filter((n) => n.kind === 'BATCH_CHANGED')).toHaveLength(1);
    const open = (await t.as('super').get(`/batches/${b.id}`)).body.data;
    expect(open).toMatchObject({ external_ended_at: null, end_from: 'IPP' });
    expect((await t.as('super').post(`/batch-conflicts/${open.conflicts[0].id}/accept`, { note: 'Ended later' })).status).toBe(200);
    expect((await milestonesOf(t, b.id))[1]!.expected_date).toBe('2027-04-05');
    expect((await told(b.id)).filter((n) => n.kind === 'BATCH_CHANGED')).toEqual([]);
  });

  it('ends by itself with its real end date, and the milestones its Annexure puts on the end wait for that', async () => {
    const b = await byName('IPP batch 1');
    const waits = 'The batch has not ended in IPP yet';
    const [m1, m2, m3] = await milestonesOf(t, b.id);
    expect(m1!.blockers).not.toContain(waits);
    expect(m2!.blockers).toContain(waits);
    expect(m3!.blockers).toContain(waits);
    /* The planned end date goes by: still nothing to invoice for the completion. */
    setToday('2027-04-06');
    try {
      await runJob(jobOf('milestone-refresh')!);
      expect((await milestonesOf(t, b.id))[1]).toMatchObject({ status: 'DUE', can_generate: false, blockers: expect.arrayContaining([waits]) });
      /* A difference is open when it ends: settled by the end. */
      started[0] = batch(1, course(1), { end_date: '2027-04-07' });
      expect(await sync()).toMatchObject({ conflicts: 1 });
      setToday('2027-04-08');
      started[0] = batch(1, course(1), { status: 'ENDED', end_date: '2027-04-08', ended_at: '2027-04-08T11:00:00.000Z' });
      expect(await sync()).toMatchObject({ updated: 1, conflicts: 0 });
      const now = (await t.as('super').get(`/batches/${b.id}`)).body.data;
      expect(now).toMatchObject({ status: 'APPROVED', end_date: '2027-04-08', external_ended_at: '2027-04-08T11:00:00.000Z', conflicts: [] });
      const after = await milestonesOf(t, b.id);
      expect(after.map((m) => m.expected_date)).toEqual(['2027-01-01', '2027-04-08', '2027-07-07']);
      /* The end was all that the completion waited for. */
      expect(after[1]).toMatchObject({ status: 'DUE', can_generate: true, blockers: [] });
      const note = (await told(b.id)).filter((n) => n.kind === 'BATCH_ENDED');
      expect(note).toHaveLength(1);
      expect(note[0]!.title).toBe('IPP-B-0001 · IPP batch 1 ended on 08/04/2027');
      expect(note[0]!.body).toMatch(/^By Annexure 1: M2 .* \(40%\) from 08\/04\/2027; M3 .* \(10%\) from 07\/07\/2027\.$/);
      const log = (await t.db.query<{ reason: string }>("SELECT reason FROM audit_logs WHERE action = 'batch.end_from_api' AND record_id = $1", [b.id])).rows;
      expect(log).toEqual([{ reason: 'The batch ended in IPP' }]);
      expect(await sync()).toMatchObject({ updated: 0, conflicts: 0 });
    } finally {
      setToday('2026-12-18');
    }
  });

  it('does not lose its placement milestone by time while it has not ended yet', async () => {
    const b = await byName('IPP batch 2');
    const [, , m3] = await milestonesOf(t, b.id);
    const stipulated = (days: number | null) => t.db.query('UPDATE batch_milestones SET not_payable_after_days = $2 WHERE id = $1', [m3!.id, days]);
    await stipulated(5);
    setToday('2027-12-31');
    try {
      await runJob(jobOf('milestone-refresh')!);
      expect((await milestonesOf(t, b.id))[2]!.status).toBe('DUE');
    } finally {
      setToday('2026-12-18');
      await stipulated(null);
      await runJob(jobOf('milestone-refresh')!);
    }
  });

  it('keeps its centre as it is there: renamed there, renamed here; nobody changes it here', async () => {
    const b = await byName('IPP batch 1');
    const there = { id: 'a7e0c9f4-0c1b-4a53-bb0a-3f1f5f0f9e21', code: 'NC-1', name: 'Sample Centre East' };
    const [before] = (await t.as('super').get('/centres')).body.data as { id: string }[];
    started = started.map((x) => ({ ...x, centre: there }));
    await sync();
    const [centre, ...more] = (await t.as('super').get('/centres')).body.data as { id: string; name: string }[];
    expect(more).toEqual([]);
    expect(centre).toMatchObject({ id: before!.id, name: 'Sample Centre East' });
    const own = (await t.as('super').post('/centres', { name: 'Typed here' })).body.data as { id: string };
    const moved = await t.as('super').patch(`/batches/${b.id}`, { centre_id: own.id, reason: 'Other centre' });
    expect(moved.status).toBe(422);
    expect(JSON.stringify(moved.body)).toContain('The centre is kept in IPP');
    expect((await t.as('super').patch(`/batches/${b.id}`, { centre_id: centre!.id, remarks: 'Same centre', reason: 'Remark' })).status).toBe(200);
    expect((await t.as('super').get(`/batches/${b.id}`)).body.data.centre_from).toBe('IPP');
    expect((await t.as('super').patch(`/centres/${centre!.id}`, { name: 'My name' })).status).toBe(422);
    expect((await t.as('super').delete(`/centres/${centre!.id}`)).status).toBe(409);
    started = started.map((x) => ({ ...x, centre: { ...there, name: 'Sample Centre' } }));
    await sync();
  });

  it('a centre given several districts in one answer keeps its own, instead of changing at every call', async () => {
    const before = started;
    const at = (n: number, district: string) => batch(n, course(1), { centre: { id: 'centre-9', code: 'NC-9', name: 'Shared Centre' }, district: { id: district, name: district } });
    const now = async () => ((await t.as('super').get('/centres?search=Shared')).body.data as { district_name: string }[]).map((c) => c.district_name);
    const updates = async () => (await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE action = 'centre.update'")).rows[0]!.n;
    started = [...before, at(90, 'Nashik'), at(91, 'Pune'), at(92, 'Dhule')];
    await sync();
    const n = await updates();
    await sync();
    await sync();
    expect(await now()).toEqual(['Nashik']);
    expect(await updates()).toBe(n);
    /* With one district again, it follows. */
    started = [...before, at(90, 'Pune'), at(91, 'Pune'), at(92, 'Pune')];
    await sync();
    expect(await now()).toEqual(['Pune']);
    expect(await updates()).toBe(n + 1);
    started = before;
  });

  it('takes the centre entered here by hand with the same code, and a new centre is added', async () => {
    const mine = (await t.as('super').post('/centres', { name: 'Nashik', code: 'NC-2' })).body.data as { id: string };
    const at = (n: number, id: string, code: string, name: string, district: string) => batch(n, course(1), { centre: { id, code, name }, district: { id: district, name: district } });
    started.push(at(50, 'centre-2', 'nc-2', 'Nashik Centre', 'Nashik'), at(51, 'centre-3', 'NC-3', 'Nashik Centre', 'Pune'));
    await sync();
    const list = (await t.as('super').get('/centres?search=nashik')).body.data as { id: string; code: string; district_name: string; batches: number; source: string }[];
    expect(list.map((c) => [c.code, c.district_name, c.batches, c.source])).toEqual([['nc-2', 'Nashik', 1, 'API'], ['NC-3', 'Pune', 1, 'API']]);
    expect(list[0]!.id).toBe(mine.id);
    await starts('IPP batch 50');
    const here = async (url: string) => ((await t.as('super').get(url)).body.data as { name: string }[]).map((b) => b.name);
    expect(await here(`/batches?centre_id=${mine.id}`)).toEqual(['IPP batch 50']);
    expect(await here(`/invoicing/batches?centre_id=${mine.id}`)).toEqual(['IPP batch 50']);
  });

  it('with a course only named like one here takes that course by itself: nobody confirms it, and each batch id is still configured on its own', async () => {
    /* The same technology at other centres: other ids and codes. */
    started.push(batch(3, { ...course(3), name: 'Course of IPP 1' }), batch(4, { ...course(4), name: 'course of ipp 1' }));
    await sync();
    const first = await byName('IPP batch 1');
    for (const n of [3, 4]) {
      const b = (await inLobby(`IPP batch ${n}`))!;
      expect(b.course_id).toBe(first.course_id);
      expect(b.needs.map((x) => x.code)).toEqual(['CONFIGURE']);
      expect((await t.as('super').post(`/lobby/${b.id}/course`, { course_id: b.course_id })).status).toBe(404);
    }
    expect((await t.db.query<{ external_id: string }>('SELECT external_id FROM course_links WHERE course_id = $1', [first.course_id])).rows.map((x) => x.external_id)).toEqual(expect.arrayContaining([course(3).id, course(4).id]));
    /* A batch that waited for the confirmation before goes on with the next answer. */
    await t.db.query("UPDATE batches SET course_id = NULL WHERE external_code = 'IPP-B-0004'");
    expect((await inLobby('IPP batch 4'))!.needs.map((x) => x.code)).toEqual(['COURSE']);
    await sync();
    expect((await inLobby('IPP batch 4'))!.needs.map((x) => x.code)).toEqual(['CONFIGURE']);
  });

  it('is found by its batch id', async () => {
    const found = await t.as('super').get('/batches?search=ipp-b-0003');
    expect(found.body.data.map((b: { external_code: string }) => b.external_code)).toEqual(['IPP-B-0003']);
  });

  it('takes the course entered here by hand with the same code', async () => {
    const program = (await t.db.query<{ id: string }>("SELECT id FROM programs WHERE code = 'IPP'")).rows[0]!.id;
    const mine = await t.as('super').post('/courses', { program_id: program, name: 'Entered by hand', code: 'TECH_7' });
    started.push(batch(7, course(7)));
    await sync();
    expect((await byName('IPP batch 7')).course_id).toBe(mine.body.data.id);
  });

  it('says when the fee starts too late, or the course has two Annexures', async () => {
    started.push(batch(8, course(8)));
    await sync();
    const b = (await inLobby('IPP batch 8'))!;
    await makeFinancialConfig(t, b.course_id!, 'ANNEXURE_1', { effective_from: '2027-02-01' });
    expect((await inLobby('IPP batch 8'))!.needs).toEqual([{ code: 'FEE', text: 'The fee of this course is not in force on 01/01/2027, the start date of the batch' }]);
    await makeFinancialConfig(t, b.course_id!, 'ANNEXURE_2', { effective_from: '2027-01-01', effective_to: '2027-01-31' });
    await starts('IPP batch 8');

    started.push(batch(9, course(9)));
    await sync();
    const two = (await inLobby('IPP batch 9'))!;
    /* Both in one go, so that neither is the only one when the batch is looked at. */
    const drafts = [];
    for (const a of ['ANNEXURE_1', 'ANNEXURE_2'] as const)
      drafts.push((await t.as('super').post('/financial-configs', { course_id: two.course_id, annexure_type_id: await annexureId(t.db, a), fee_per_student: '9000.00', fee_includes_gst: a === 'ANNEXURE_2', gst_rate: '18', effective_from: '2026-11-13' })).body.data.id);
    await t.db.query("UPDATE course_financial_configs SET status = 'ACTIVE', activated_at = now() WHERE id IN ($1, $2)", drafts);
    await sync();
    expect((await inLobby('IPP batch 9'))!.needs.map((n) => n.code)).toContain('ANNEXURE_CHOICE');
    const chosen = await t.as('super').patch(`/batches/${two.id}`, { annexure_type_id: await annexureId(t.db, 'ANNEXURE_2') });
    expect(chosen.status).toBe(200);
    await starts('IPP batch 9');
  });

  it('is asked for by the scheduled job, which writes no audit row when nothing is new', async () => {
    const audits = async () => (await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs')).rows[0]!.n;
    await sync();
    const before = await audits();
    await t.db.query("UPDATE api_configurations SET last_checked_at = now() - interval '61 seconds'");
    expect(await runJob(jobOf('api-sync')!)).toMatchObject({ status: 'SUCCESS', summary: { synced: 1 } });
    expect(await audits()).toBe(before);
    started.push(batch(10, course(1)));
    await t.db.query("UPDATE api_configurations SET last_checked_at = now() - interval '61 seconds'");
    await runJob(jobOf('api-sync')!);
    expect((await inLobby('IPP batch 10'))!.needs.map((n) => n.code)).toEqual(['CONFIGURE']);
  });
});

/* A user generates every invoice that can be. */
async function issueReady(batchId: string) {
  for (const m of (await t.db.query<{ id: string }>('SELECT id FROM batch_milestones WHERE batch_id = $1 AND can_generate ORDER BY sequence', [batchId])).rows) {
    const r = await t.as('user').post(`/batch-milestones/${m.id}/invoices`, {});
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }
}

describe('any number of Annexures', () => {
  const add = (body: object, who: 'super' | 'admin' = 'super') => t.as(who).post('/annexure-types', body);

  it('are added empty or like another one, by whom may configure them', async () => {
    expect((await add({ name: 'Annexure 3' }, 'admin')).status).toBe(403);
    const r = await add({ name: 'Annexure 3', description: 'For short courses' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toMatchObject({ code: 'ANNEXURE_3', workflow: 'STANDARD', rules: STANDARD_RULES, draft_set_id: null });
    expect((await add({ name: 'annexure 3' })).status).toBe(409);
    expect((await t.as('super').patch(`/annexure-types/${r.body.data.id}`, { name: 'Annexure 1' })).status).toBe(409);
    const copy = await add({ name: 'Annexure 1 for evening batches', copy_from: await annexureId(t.db, 'ANNEXURE_1') });
    expect(copy.body.data.rules.first_milestone).toBe('COMMENCEMENT');
    const draft = (await t.as('super').get(`/milestone-configs/${copy.body.data.draft_set_id}`)).body.data;
    expect(draft).toMatchObject({ status: 'DRAFT', version: 1, annexure_type_id: copy.body.data.id });
    expect(draft.items.map((i: { percentage: string }) => i.percentage)).toEqual(['50.00', '40.00', '10.00']);
  });

  it('take any payment terms: 50% on the first day, 40% on the 15th, 10% on placement; the invoices follow', async () => {
    const a = (await add({ name: 'Annexure 4' })).body.data;
    const item = (sequence: number, name: string, percentage: string, over: object) => ({ sequence, code: `M${sequence}`, name, percentage, eligibility_condition: 'As agreed', ...over });
    const set = await t.as('super').post('/milestone-configs', {
      annexure_type_id: a.id, name: 'Payment terms', effective_from: '2026-11-13',
      items: [
        item(1, 'First day', '50', { eligibility_type: 'COMMENCEMENT', date_method: 'START_DATE' }),
        item(2, '15th day', '40', { eligibility_type: 'CUSTOM', date_method: 'DAYS_FROM_START', date_value: '14' }),
        item(3, 'Placement', '10', { eligibility_type: 'PLACEMENT', date_method: 'DAYS_FROM_END', date_value: '90', placement_threshold: '75' }),
      ],
    });
    expect(set.status, JSON.stringify(set.body)).toBe(201);
    expect((await t.as('super').post(`/milestone-configs/${set.body.data.id}/activate`, {})).status).toBe(200);
    await t.as('super').put('/company', {
      name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27', gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A',
      bank_name: 'Test Bank', bank_account_name: 'Test Vendor Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'TEST0000001', bank_branch: 'Test Branch',
    });
    await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5' });

    started.push(batch(20, course(20)));
    await sync();
    const b = (await inLobby('IPP batch 20'))!;
    const fee = await t.as('super').post('/financial-configs', { course_id: b.course_id, annexure_type_id: a.id, fee_per_student: '10000.00', fee_includes_gst: false, gst_rate: '18', effective_from: '2026-11-13' });
    await t.as('super').post(`/financial-configs/${fee.body.data.id}/activate`, {});
    await references(b.id);
    await starts('IPP batch 20');
    expect((await milestonesOf(t, b.id)).map((m) => [m.percentage, m.expected_date])).toEqual([['50.00', '2027-01-01'], ['40.00', '2027-01-15'], ['10.00', '2027-06-29']]);

    const invoices = async () => (await t.db.query<{ milestone_code: string; workflow: string; taxable_amount: string; invoice_date: string }>(
      'SELECT milestone_code, workflow, taxable_amount, invoice_date FROM invoices WHERE batch_id = $1 ORDER BY milestone_code', [b.id])).rows;
    const on = async (day: string) => {
      setToday(day);
      await runJob(jobOf('milestone-refresh')!);
      await issueReady(b.id);
    };
    try {
      await on('2026-12-31');
      expect(await invoices()).toEqual([]);
      await on('2027-01-01');
      /* 28 students × 10,000 × 50%. */
      expect(await invoices()).toEqual([{ milestone_code: 'M1', workflow: 'STANDARD', taxable_amount: '140000.00', invoice_date: '2027-01-01' }]);
      await on('2027-01-14');
      expect(await invoices()).toHaveLength(1);
      await on('2027-01-15');
      expect((await invoices())[1]).toMatchObject({ milestone_code: 'M2', taxable_amount: '112000.00', invoice_date: '2027-01-15' });
      /* Placement waits for its verification, whatever the day. */
      await on('2027-07-01');
      expect(await invoices()).toHaveLength(2);
    } finally {
      setToday('2026-12-18');
    }
  });

  it('the invoice of the completion is up to the Annexure: 40% at the end of the batch, nothing where it has no such milestone', async () => {
    const make = async (name: string, completion: boolean) => {
      const a = (await add({ name })).body.data;
      const first = { sequence: 1, code: 'M1', name: 'First day', percentage: completion ? '60' : '100', eligibility_type: 'COMMENCEMENT', eligibility_condition: 'As agreed', date_method: 'START_DATE' };
      const last = { sequence: 2, code: 'M2', name: 'Completion', percentage: '40', eligibility_type: 'COMPLETION', eligibility_condition: 'As agreed', date_method: 'END_DATE' };
      const set = await t.as('super').post('/milestone-configs', { annexure_type_id: a.id, name: 'Terms', effective_from: '2026-11-13', items: completion ? [first, last] : [first] });
      expect((await t.as('super').post(`/milestone-configs/${set.body.data.id}/activate`, {})).status, JSON.stringify(set.body)).toBe(200);
      return a.id as string;
    };
    const annexures = [await make('Annexure 5', true), await make('Annexure 6', false)];
    started.push(batch(21, course(21)), batch(22, course(22)));
    await sync();
    const ids: string[] = [];
    for (const [i, n] of [21, 22].entries()) {
      const b = (await inLobby(`IPP batch ${n}`))!;
      ids.push(b.id);
      const fee = await t.as('super').post('/financial-configs', { course_id: b.course_id, annexure_type_id: annexures[i], fee_per_student: '10000.00', fee_includes_gst: false, gst_rate: '18', effective_from: '2026-11-13' });
      await t.as('super').post(`/financial-configs/${fee.body.data.id}/activate`, {});
      await references(b.id);
      await starts(`IPP batch ${n}`);
    }
    const invoices = async (id: string) => (await t.db.query<{ milestone_code: string }>('SELECT milestone_code, taxable_amount, invoice_date FROM invoices WHERE batch_id = $1 ORDER BY milestone_code', [id])).rows;
    const on = async (day: string) => {
      setToday(day);
      await runJob(jobOf('milestone-refresh')!);
      for (const id of ids) await issueReady(id);
    };
    try {
      /* The planned last day has gone by and nobody has ended the batches: only the first invoice. */
      await on('2027-04-01');
      for (const id of ids) expect((await invoices(id)).map((i) => i.milestone_code)).toEqual(['M1']);
      const over = { status: 'ENDED', end_date: '2027-04-02', ended_at: '2027-04-02T12:00:00.000Z' };
      started = started.map((x) => (['IPP batch 21', 'IPP batch 22'].includes((x as { name: string }).name) ? { ...x, ...over } : x));
      setToday('2027-04-02');
      await sync();
      await on('2027-04-02');
      /* 28 students × 10,000 × 40%, on the day it ended. */
      expect((await invoices(ids[0]!))[1]).toMatchObject({ milestone_code: 'M2', taxable_amount: '112000.00', invoice_date: '2027-04-02' });
      expect(await invoices(ids[1]!)).toHaveLength(1);
      const ended = async (id: string) => (await told(id)).find((n) => n.kind === 'BATCH_ENDED')!.body;
      expect(await ended(ids[0]!)).toBe('By Annexure 5: M2 Completion (40%) from 02/04/2027.');
      expect(await ended(ids[1]!)).toBe('Annexure 6 has no milestone left that depends on the end of the batch.');
    } finally {
      setToday('2026-12-18');
    }
  });

  it('a course made here by hand works the same', async () => {
    const ids = await makeCourse(t);
    const a = (await t.as('super').get('/annexure-types')).body.data.find((x: { name: string }) => x.name === 'Annexure 4');
    const fee = await t.as('super').post('/financial-configs', { course_id: ids.courseId, annexure_type_id: a.id, fee_per_student: '10000.00', fee_includes_gst: false, gst_rate: '18', effective_from: '2026-11-13' });
    await t.as('super').post(`/financial-configs/${fee.body.data.id}/activate`, {});
    const r = await t.as('super').post('/batches', { program_id: ids.programId, course_id: ids.courseId, name: 'By hand', batch_quantity: 10, start_date: '2027-01-01', end_date: '2027-03-31' });
    expect(r.body.data.annexure_name).toBe('Annexure 4');
    /* A batch entered by hand is approved by a person. */
    expect(r.body.data.status).toBe('DRAFT');
    expect((await lobby()).some((b) => b.name === 'By hand')).toBe(false);
  });
});

describe('each started batch configured on its own (OPEN_QUESTIONS Q-65)', () => {
  const CONFIGURE = { code: 'CONFIGURE', text: 'Configure this batch: its Annexure and fee' };

  it('waits for its own Configure even when its course has a fee, and starts alone with it', async () => {
    started.push(batch(70, course(70)), batch(71, course(70)));
    await sync();
    const a = (await inLobby('IPP batch 70'))!;
    const b = (await inLobby('IPP batch 71'))!;
    expect(a.needs.map((n) => n.code)).toEqual(['ANNEXURE']);
    /* The course gets its fee: neither batch starts by itself, each says it waits to be configured. */
    await makeFinancialConfig(t, a.course_id!, 'ANNEXURE_1');
    await sync();
    for (const name of ['IPP batch 70', 'IPP batch 71']) {
      expect((await inLobby(name))!.needs).toEqual([CONFIGURE]);
      expect((await byName(name)).status).toBe('DRAFT');
    }
    /* Configured: this one starts at once, with the fee of its course; the other one still waits. */
    const r = await configure(a.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.message).toBe('IPP-B-0070 · IPP batch 70 is configured and has started its milestones.');
    expect((await byName('IPP batch 70')).status).toBe('APPROVED');
    expect(await milestonesOf(t, a.id)).toHaveLength(3);
    expect((await byName('IPP batch 71')).status).toBe('DRAFT');
    expect((await inLobby('IPP batch 71'))!.needs).toEqual([CONFIGURE]);
    /* Who configured which batch, and when. */
    const log = await t.db.query<{ user_name: string; reason: string }>("SELECT user_name, reason FROM audit_logs WHERE action = 'batch.configure' AND record_id = $1", [a.id]);
    expect(log.rows).toEqual([{ user_name: 'Test super', reason: 'Configured in Started Courses' }]);
    expect((await t.db.query<{ configured_by: string | null }>('SELECT configured_by FROM batches WHERE id = $1', [a.id])).rows[0]!.configured_by).toBe(t.users.super.id);
    expect((await configure(b.id)).body.message).toBe('IPP-B-0071 · IPP batch 71 is configured and has started its milestones.');
  });

  it('is asked for its own Annexure and fee: another one than the course has is of this batch alone', async () => {
    started.push(batch(80, course(70)), batch(81, course(70)), batch(82, course(70), { students: null }));
    await sync();
    const [a, b, c] = [(await inLobby('IPP batch 80'))!, (await inLobby('IPP batch 81'))!, (await inLobby('IPP batch 82'))!];
    const [one, two] = [await annexureId(t.db, 'ANNEXURE_1'), await annexureId(t.db, 'ANNEXURE_2')];
    const send = (id: string, body: object) => t.as('super').post(`/lobby/${id}/configure`, body);
    const fee = { fee_per_student: '12000', gst_rate: '18' };
    const terms = async (id: string) => (await t.db.query<{ terms: { annexure: { id: string }; financial: { own_fee?: true; fee_per_student: string } } }>('SELECT terms FROM batch_financial_snapshots WHERE batch_id = $1', [id])).rows[0]?.terms;
    const fees = async () => (await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM course_financial_configs WHERE course_id = $1', [a.course_id])).rows[0]!.n;
    const before = await fees();
    /* Refused as a whole: nothing of it is kept. */
    expect((await send(a.id, { fee })).status).toBe(422);
    expect((await send(a.id, { annexure_type_id: one, fee: { ...fee, gst_rate: '60' } })).status).toBe(422);
    expect((await send(a.id, { annexure_type_id: one, fee: { ...fee, milestone_config_set_id: '00000000-0000-4000-8000-000000000000' } })).status).toBe(422);
    expect((await inLobby('IPP batch 80'))!.needs).toEqual([CONFIGURE]);
    /* Another Annexure and fee. */
    const r = await send(a.id, { annexure_type_id: two, fee });
    expect(r.body.message, JSON.stringify(r.body)).toBe('IPP-B-0080 · IPP batch 80 is configured and has started its milestones.');
    expect(await terms(a.id)).toMatchObject({ annexure: { id: two }, financial: { own_fee: true, fee_per_student: '12000.00' } });
    const log = await t.db.query<{ after: object }>("SELECT after FROM audit_logs WHERE action = 'batch.configure' AND record_id = $1", [a.id]);
    expect(log.rows[0]!.after).toMatchObject({ annexure_type_id: two, fee_for_this_batch_only: true, fee_per_student: '12000.00' });
    /* The same as the course has: it is that of the course. */
    expect((await send(b.id, { annexure_type_id: one, fee: { ...fee, fee_per_student: '10000' } })).status).toBe(200);
    expect((await terms(b.id))!.financial).toMatchObject({ fee_per_student: '10000.00' });
    expect((await terms(b.id))!.financial.own_fee).toBeUndefined();
    /* One that still waits keeps what was entered until it starts. */
    expect((await send(c.id, { annexure_type_id: one, fee: { ...fee, fee_per_student: '13000' } })).body.message).toContain('It still waits');
    expect(await terms(c.id)).toBeUndefined();
    started = started.map((x) => ((x as { id: string }).id === batch(82, course(70)).id ? batch(82, course(70)) : x));
    await sync();
    await t.as('super').post(`/batches/${c.id}/initialize`);
    expect(await terms(c.id)).toMatchObject({ financial: { own_fee: true, fee_per_student: '13000.00' } });
    /* The course has the fee it had. */
    expect(await fees()).toBe(before);
  });

  it('says what a configured batch still waits for', async () => {
    started.push(batch(72, course(70), { students: null }));
    await sync();
    const c = (await inLobby('IPP batch 72'))!;
    expect(c.needs.map((n) => n.code)).toEqual(['CONFIGURE', 'STUDENTS']);
    expect((await configure(c.id)).body.message).toBe('IPP-B-0072 · IPP batch 72 is configured. It still waits: IPP has not given the number of students yet.');
    expect((await inLobby('IPP batch 72'))!.needs.map((n) => n.code)).toEqual(['STUDENTS']);
  });

  it('is refused for an approved batch, one entered by hand, and to who may not configure', async () => {
    const started40 = await byName('IPP batch 70');
    expect((await configure(started40.id)).status).toBe(409);
    const ids = await makeCourse(t);
    const hand = await makeBatch(t, ids, 'ANNEXURE_1');
    expect((await configure(hand)).status).toBe(409);
    started.push(batch(73, course(70)));
    await sync();
    expect((await configure((await inLobby('IPP batch 73'))!.id, 'user')).status).toBe(403);
    expect((await t.as('super').post('/lobby/00000000-0000-4000-8000-000000000000/configure', {})).status).toBe(404);
  });

  it('is configured or not by its batch id: not by its name, and still so after a rename and another synchronization', async () => {
    const id = batch(74, course(70)).id;
    started.push(batch(74, course(70), { name: 'Same name' }), batch(75, course(70), { name: 'Same name' }));
    expect(await sync()).toMatchObject({ created: 2 });
    const of = async (externalId: string) => (await t.db.query<{ id: string }>('SELECT id FROM batches WHERE external_id = $1', [externalId])).rows[0]!.id;
    const states = async () => {
      const list = (await t.as('super').get('/lobby?limit=200')).body.data as { id: string; external_code: string; state: string }[];
      return Object.fromEntries(list.filter((b) => ['IPP-B-0074', 'IPP-B-0075'].includes(b.external_code)).map((b) => [b.external_code, b.state]));
    };
    const first = await of(id);
    expect((await configure(first)).status).toBe(200);
    expect(await states()).toEqual({ 'IPP-B-0074': 'CONFIGURED', 'IPP-B-0075': 'WAITING' });
    /* Renamed there: the same batch, still configured; the other one still waits. */
    started = started.map((b) => ((b as { id: string }).id === id ? { ...b, name: 'Another name' } : b));
    expect(await sync()).toMatchObject({ created: 0 });
    expect(await of(id)).toBe(first);
    expect(await states()).toEqual({ 'IPP-B-0074': 'CONFIGURED', 'IPP-B-0075': 'WAITING' });
  });
});
