import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { setToday } from '../src/lib/dates';
import { annexureId, createTestContext, makeFinancialConfig, milestonesOf, type TestContext } from './helpers/app';

/*
 * The sample answer of the IPP endpoint as its developers gave it (2026-12-19), with the field mapping the panel proposes for
 * IPP: one batch that had already ended when it was first seen, one that runs.
 */
const SAMPLE = readFileSync(join(__dirname, 'fixtures', 'ipp-sample.json'), 'utf8');
const KEY = 'test-only-key-0123456789-0123456789';
let t: TestContext;
let server: http.Server;
let configId: string;
const asked: string[] = [];

beforeAll(async () => {
  t = await createTestContext();
  setToday('2026-12-19');
  server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    const ok = req.headers.authorization === `Bearer ${KEY}`;
    res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(ok ? SAMPLE : '{"success":false,"status":401,"data":null}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const r = await t.as('super').post('/api-configs', {
    name: 'IPP', base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, endpoint: '/api/v1/ipp/integrations/invoicing/batches',
    request_params: { started_from: '2026-09-01' }, auth_type: 'BEARER', credentials: { token: KEY }, records_path: 'data', sync_frequency_minutes: 1, auto_start: true, is_enabled: true,
    field_mapping: {
      external_id: 'id', batch_code: 'code', name: 'name', program_code: 'program.code', program_name: 'program.name',
      course_external_id: 'course.id', course_code: 'course.code', course_name: 'course.name',
      centre_external_id: 'centre.id', centre_code: 'centre.code', centre_name: 'centre.name', district_name: 'district.name',
      batch_quantity: 'size', approved_quantity: 'students', start_date: 'start_date', end_date: 'end_date', started_at: 'started_at', ended_at: 'ended_at',
    },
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
});

it('a batch once configured is read only in the list; the one left is still to configure', async () => {
  const [, twelve] = await list();
  await makeFinancialConfig(t, twelve!.course_id, 'ANNEXURE_1');
  expect((await list()).map((b) => [b.name, b.state])).toEqual([['Sample Batch 7', 'WAITING'], ['Sample Batch 12', 'CONFIGURED']]);
  /* The same answer again changes nothing and makes nothing twice. */
  expect(await sync()).toMatchObject({ created: 0, updated: 0, unchanged: 2, conflicts: 0, errors: [] });
  expect((await t.as('super').get('/lobby/count')).body.data).toEqual({ waiting: 1, configured: 1 });
});

it('a batch that had ended before it was first seen does not wait for its end', async () => {
  const [seven] = await list();
  await makeFinancialConfig(t, seven!.course_id, 'ANNEXURE_1', { effective_from: '2026-09-01' });
  const still = async () => (await list()).find((b) => b.id === seven!.id)!;
  /* The payment terms of Annexure 1 as delivered apply to batches from 13/11/2026 on; this one started before that. */
  expect(await still()).toMatchObject({ state: 'WAITING', needs: [{ code: 'MILESTONES', text: 'The payment terms of the Annexure are not in force on 10/09/2026, the start date of the batch: let them apply from that day or earlier' }] });
  const set = (await t.as('super').get(`/milestone-configs?annexure_type_id=${await annexureId(t.db, 'ANNEXURE_1')}&status=ACTIVE`)).body.data[0];
  const items = set.items.map((i: { sequence: number; date_method: string; date_value: string | null }) => ({ sequence: i.sequence, date_method: i.date_method, date_value: i.date_value, fixed_date: null }));
  const r = await t.as('super').post(`/milestone-configs/${set.id}/schedule`, { effective_from: '2026-09-10', items });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  expect(await still()).toMatchObject({ state: 'CONFIGURED', needs: [] });
  const m = await milestonesOf(t, seven!.id);
  expect(m.map((x) => [x.code, x.expected_date, x.invoice_quantity])).toEqual([['M1', '2026-09-10', 28], ['M2', '2026-12-14', 28], ['M3', '2027-03-14', 28]]);
  for (const x of m) expect(x.blockers.join()).not.toMatch(/has not ended/);
  /* The one that runs does wait for it. */
  const twelve = (await list()).find((b) => b.name === 'Sample Batch 12')!;
  expect((await milestonesOf(t, twelve.id))[1]!.blockers).toContain('The batch has not ended in IPP yet');
});
