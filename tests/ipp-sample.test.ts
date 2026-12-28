import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { annexureId, createTestContext, makeFinancialConfig, milestonesOf, type TestContext } from './helpers/app';

/*
 * The sample answer of the IPP endpoint as its developers gave it (2026-12-19). Only the address and the token are entered, the
 * fields are recognised from the answer: one batch that had already ended when it was first seen, one that runs.
 */
const SAMPLE = readFileSync(join(__dirname, 'fixtures', 'ipp-sample.json'), 'utf8');
const KEY = 'test-only-key-0123456789-0123456789';
let t: TestContext;
let server: http.Server;
let configId: string;
const asked: string[] = [];
let answer = SAMPLE;

beforeAll(async () => {
  t = await createTestContext();
  setToday('2026-12-19');
  server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const ok = req.headers.authorization === `Bearer ${KEY}`;
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(ok ? answer : '{"success":false,"status":401,"data":null}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const r = await t.as('super').post('/api-configs', {
    name: 'IPP', base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, endpoint: '/api/v1/ipp/integrations/invoicing/batches',
    request_params: { started_from: '2026-09-01' }, auth_type: 'BEARER', credentials: { token: KEY }, sync_frequency_minutes: 1, auto_start: true, is_enabled: true,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  configId = r.body.data.id;
});
afterAll(() => {
  setToday('2026-12-18');
  return new Promise<void>((r) => server.close(() => r()));
});

interface Row {
  id: string;
  name: string;
  course_id: string;
  state: string;
  needs: { code: string; text: string }[];
}
const list = async () => (await t.as('super').get('/lobby')).body.data as Row[];
const sync = async () => (await t.as('super').post(`/api-configs/${configId}/sync`)).body.data;

/* What was agreed with IPP (docs/IPP_REQUIREMENT_STARTED_BATCHES.md, section 8). */
const AGREED = {
  external_id: 'id', batch_code: 'code', name: 'name', program_code: 'program.code', program_name: 'program.name', course_external_id: 'course.id', course_code: 'course.code', course_name: 'course.name',
  centre_external_id: 'centre.id', centre_code: 'centre.code', centre_name: 'centre.name', district_name: 'district.name', batch_quantity: 'size', approved_quantity: 'students',
  start_date: 'start_date', end_date: 'end_date', started_at: 'started_at', ended_at: 'ended_at',
};
const connection = async () => (await t.as('super').get(`/api-configs/${configId}`)).body.data;
/* Each started batch is configured on its own (OPEN_QUESTIONS Q-65): the fee of the course is not enough. */
const configure = async (id: string) => {
  const r = await t.as('super').post(`/lobby/${id}/configure`, {});
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.message as string;
};
const CONFIGURE = { code: 'CONFIGURE', text: 'Configure this batch: the Annexure and fee of its course are filled in' };

it('is read without a warning: both batches wait for their configuration, with centre, dates and students', async () => {
  expect(await sync()).toMatchObject({ status: 'SUCCESS', created: 2, skipped: 0, errors: [] });
  expect(asked.at(-1)).toBe('GET /api/v1/ipp/integrations/invoicing/batches?started_from=2026-09-01');
  expect(await list()).toEqual([
    expect.objectContaining({
      name: 'Sample Batch 7', external_code: 'IPP-B-0007', state: 'WAITING', course_name: 'Full Stack Development', program_name: '3 Month Internship Placement Program',
      centre_name: 'Sample Centre Nashik', centre_code: 'NC-1', district_name: 'Nashik', batch_quantity: 30, approved_quantity: 28, start_date: '2026-09-10', end_date: '2026-12-14',
      external_started_at: '2026-09-10T05:40:12.000Z', external_ended_at: '2026-12-14T11:20:45.000Z',
    }),
    expect.objectContaining({
      name: 'Sample Batch 12', external_code: 'IPP-B-0012', state: 'WAITING', course_name: 'Data Science', centre_name: 'Sample Centre Pune', centre_code: 'PC-1', district_name: 'Pune',
      batch_quantity: 30, approved_quantity: 30, start_date: '2026-12-15', end_date: '2027-03-15', external_ended_at: null,
    }),
  ]);
  for (const b of await list()) expect(b.needs.map((n) => n.code)).toEqual(['ANNEXURE']);
  /* Recognised by itself, kept on the connection and in its history. */
  expect(await connection()).toMatchObject({ records_path: 'data', field_mapping: AGREED, date_format: 'YYYY-MM-DD' });
  const log = await t.db.query<{ after: object }>("SELECT after FROM audit_logs WHERE action = 'api_config.recognise'");
  expect(log.rows).toEqual([{ after: { records_path: 'data', field_mapping: AGREED, date_format: 'YYYY-MM-DD' } }]);
});

it('a batch once configured is read only in the list; the one left is still to configure', async () => {
  const [, twelve] = await list();
  await makeFinancialConfig(t, twelve!.course_id, 'ANNEXURE_1');
  expect((await list()).find((b) => b.id === twelve!.id)).toMatchObject({ state: 'WAITING', needs: [CONFIGURE] });
  expect(await configure(twelve!.id)).toBe('Sample Batch 12 is configured and has started its milestones.');
  expect((await list()).map((b) => [b.name, b.state])).toEqual([['Sample Batch 7', 'WAITING'], ['Sample Batch 12', 'CONFIGURED']]);
  /* The same answer again changes nothing and makes nothing twice. */
  expect(await sync()).toMatchObject({ created: 0, updated: 0, unchanged: 2, conflicts: 0, errors: [] });
  expect((await t.as('super').get('/lobby/count')).body.data).toEqual({ waiting: 1, configured: 1 });
});

it('a batch that had ended before it was first seen does not wait for its end', async () => {
  const [seven] = await list();
  await makeFinancialConfig(t, seven!.course_id, 'ANNEXURE_1', { effective_from: '2026-09-01' });
  const still = async () => (await list()).find((b) => b.id === seven!.id)!;
  /* A fee tied to one version of the terms: said at the fee, because the dates of that version cannot be changed. */
  const pinned = (await t.as('super').get(`/financial-configs?course_id=${seven!.course_id}&status=ACTIVE`)).body.data[0].id as string;
  const setId = (await t.as('super').get(`/milestone-configs?annexure_type_id=${await annexureId(t.db, 'ANNEXURE_1')}&status=ACTIVE`)).body.data[0].id as string;
  await t.db.query('UPDATE course_financial_configs SET milestone_config_set_id = $2 WHERE id = $1', [pinned, setId]);
  expect((await still()).needs[0]).toMatchObject({ code: 'FEE_TERMS', text: expect.stringContaining('not in force on 10/09/2026') });
  await t.db.query('UPDATE course_financial_configs SET milestone_config_set_id = NULL WHERE id = $1', [pinned]);
  /* The payment terms of Annexure 1 as delivered apply to batches from 13/11/2026 on; this one started before that. */
  expect(await still()).toMatchObject({ state: 'WAITING', needs: [{ code: 'MILESTONES', text: 'The payment terms of the Annexure are not in force on 10/09/2026, the start date of the batch: let them apply from that day or earlier' }, CONFIGURE] });
  const set = (await t.as('super').get(`/milestone-configs?annexure_type_id=${await annexureId(t.db, 'ANNEXURE_1')}&status=ACTIVE`)).body.data[0];
  const items = set.items.map((i: { sequence: number; date_method: string; date_value: string | null }) => ({ sequence: i.sequence, date_method: i.date_method, date_value: i.date_value, fixed_date: null }));
  const r = await t.as('super').post(`/milestone-configs/${set.id}/schedule`, { effective_from: '2026-09-10', items });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(await still()).toMatchObject({ state: 'WAITING', needs: [CONFIGURE] });
  /* Configured, then its fee is withdrawn before it starts: it starts by itself with the new fee. */
  await t.db.query('UPDATE batches SET configured_at = now() WHERE id = $1', [seven!.id]);
  expect((await t.as('super').post(`/financial-configs/${pinned}/deactivate`, { reason: 'Entered again' })).status).toBe(200);
  expect((await still()).needs.map((n) => n.code)).toEqual(['FEE']);
  await makeFinancialConfig(t, seven!.course_id, 'ANNEXURE_1', { effective_from: '2026-09-01' });
  expect(await still()).toMatchObject({ state: 'CONFIGURED', needs: [] });
  const m = await milestonesOf(t, seven!.id);
  expect(m.map((x) => [x.code, x.expected_date, x.invoice_quantity])).toEqual([['M1', '2026-09-10', 28], ['M2', '2026-12-14', 28], ['M3', '2027-03-14', 28]]);
  for (const x of m) expect(x.blockers.join()).not.toMatch(/has not ended/);
  /* The one that runs does wait for it. */
  const twelve = (await list()).find((b) => b.name === 'Sample Batch 12')!;
  expect((await milestonesOf(t, twelve.id))[1]!.blockers).toContain('The batch has not ended in IPP yet');
});

/*
 * What the first answer of the running test system of IPP had beyond the sample (2026-12-19), with made-up names: started batches
 * without dates, one end before the planned day, a start still to come, and two courses of one name.
 */
it('takes over what the running system sends beside the sample', async () => {
  const one = (JSON.parse(SAMPLE) as { data: Record<string, unknown>[] }).data[1]!;
  const row = (n: number, over: object) => ({ ...one, id: `00000000-0000-4000-8000-00000000010${n}`, code: `IPP-B-010${n}`, name: `Made-up Batch ${n}`, ...over });
  const php = (id: string, code: string) => ({ id, code, name: 'PHP' });
  answer = JSON.stringify({
    success: true,
    data: [
      row(1, { status: 'END_DUE', start_date: null, end_date: null }),
      row(2, { status: 'ENDED', course: php('php-a', 'T13'), start_date: '2026-12-14', end_date: '2027-04-11', ended_at: '2026-12-14T05:26:00.000Z' }),
      row(3, { course: php('php-b', 'T16') }),
      row(4, { status: 'SCHEDULED', start_date: '2026-12-23', started_at: '2026-12-14T10:53:55.198Z' }),
    ],
  });
  expect(await sync()).toMatchObject({ status: 'SUCCESS', created: 4, skipped: 0, errors: [] });
  const [none, early, second, later] = await Promise.all([1, 2, 3, 4].map(async (n) => (await list()).find((b) => b.name === `Made-up Batch ${n}`)!));
  expect(none).toMatchObject({ state: 'WAITING', needs: [{ code: 'VALUES', text: 'Enter the start date, end date of the batch' }, CONFIGURE] });
  expect(second).toMatchObject({ state: 'WAITING', needs: [{ code: 'COURSE', text: 'Confirm which course "PHP" is here' }] });
  /* Of a course configured before: it waits for its own Configure, then starts (what was reported on 2026-12-21). */
  expect(later).toMatchObject({ state: 'WAITING', start_date: '2026-12-23', needs: [CONFIGURE] });
  await configure(later!.id);
  expect((await list()).find((b) => b.id === later!.id)).toMatchObject({ state: 'CONFIGURED' });
  expect((await milestonesOf(t, later!.id))[0]).toMatchObject({ expected_date: '2026-12-23', status: 'UPCOMING' });
  /* Ended early: the end date IPP gives counts, not the moment of the end (OPEN_QUESTIONS Q-60). */
  await makeFinancialConfig(t, early!.course_id, 'ANNEXURE_1');
  await configure(early!.id);
  expect((await milestonesOf(t, early!.id)).map((m) => [m.code, m.expected_date])).toEqual([['M1', '2026-12-14'], ['M2', '2027-04-11'], ['M3', '2027-07-10']]);
});

it('says what is wrong when the batch id names a value or the token is not accepted', async () => {
  const c = (await t.as('super').get(`/api-configs/${configId}`)).body.data;
  const body = (over: object) => {
    const { name, base_url, endpoint, http_method, auth_type, request_params, records_path, field_mapping, date_format, sync_frequency_minutes, timeout_ms, auto_start, is_enabled } = c;
    return { name, base_url, endpoint, http_method, auth_type, request_params, records_path, field_mapping, date_format, sync_frequency_minutes, timeout_ms, auto_start, is_enabled, ...over };
  };
  const save = async (over: object) => t.as('super').put(`/api-configs/${configId}`, body(over));
  expect((await save({ field_mapping: { ...c.field_mapping, external_id: 'IPP-B-0012' } })).status).toBe(200);
  expect((await sync()).errors[0]).toMatchObject({ level: 'skipped', message: 'The record has no value in "IPP-B-0012", the field entered as the batch id' });
  const { external_id: _id, ...without } = c.field_mapping;
  /* Emptied, it is recognised again; a test does it too, and shows the fullest record. */
  expect((await save({ field_mapping: without, records_path: '' })).status).toBe(200);
  const tested = (await t.as('super').post(`/api-configs/${configId}/test`)).body.data;
  expect(tested).toMatchObject({ ok: true, records_found: 4, recognised: true, mapped_preview: { external_id: '00000000-0000-4000-8000-000000000102', end_date: '2027-04-11' } });
  expect((await connection()).field_mapping).toEqual(AGREED);
  expect((await save({ credentials: { token: 'another' } })).status).toBe(200);
  expect((await t.as('super').post(`/api-configs/${configId}/test`)).body.data).toMatchObject({ ok: false, http_status: 401, error: 'The API answered with HTTP 401: it does not accept the token or key' });
});
