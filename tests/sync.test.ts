import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { annexureId, createTestContext, makeCourse, makeFinancialConfig, type TestContext } from './helpers/app';

/*
 * The third-party API is a fake HTTP server on 127.0.0.1 made by this test: its paths and field names are test inventions,
 * set through the field mapping exactly as the real API's will be (no real endpoint is assumed anywhere in the code).
 */
let t: TestContext;
let server: http.Server;
let baseUrl: string;
let answer: { status: number; body: unknown } = { status: 200, body: { data: { items: [] } } };
const seen: { authorization?: string; url?: string }[] = [];

beforeAll(async () => {
  t = await createTestContext();
  server = http.createServer((req, res) => {
    seen.push({ authorization: req.headers.authorization, url: req.url });
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const MAPPING = {
  external_id: 'batchId',
  name: 'batchName',
  course_code: 'course.code',
  batch_quantity: 'qty',
  start_date: 'dates.start',
  end_date: 'dates.end',
  annexure_code: 'annexure',
};

const record = (over: Record<string, unknown> = {}) => ({
  batchId: 'EXT-1',
  batchName: 'API Batch 1',
  course: { code: 'SYNC1' },
  qty: '30',
  dates: { start: '01/01/2027', end: '31/03/2027' },
  annexure: 'annexure_1',
  ...over,
});

let configId: string;
const sync = async () => {
  const r = await t.as('admin').post(`/api-configs/${configId}/sync`);
  expect(r.status).toBe(200);
  return r.body.data as { status: string; created: number; updated: number; unchanged: number; skipped: number; conflicts: number; errors: { record: string; level: string; message: string }[]; error_message: string | null };
};
const batchByExternal = async (id: string) =>
  (await t.db.query<Record<string, unknown>>('SELECT * FROM batches WHERE external_id = $1', [id])).rows[0]!;

describe('API configuration', () => {
  it('stores credentials encrypted and never returns them', async () => {
    await makeCourse(t, { code: 'SYNC1' });
    const r = await t.as('super').post('/api-configs', {
      name: 'Test batch API',
      base_url: baseUrl,
      endpoint: '/v1/batches',
      auth_type: 'BEARER',
      credentials: { token: 'test-only-token-123' },
      request_params: { page_size: 500 },
      records_path: 'data.items',
      field_mapping: MAPPING,
      date_format: 'DD/MM/YYYY',
      sync_frequency_minutes: 60,
      is_enabled: true,
    });
    expect(r.status).toBe(201);
    configId = r.body.data.id;
    expect(r.body.data.has_credentials).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain('test-only-token-123');
    const stored = await t.db.query<{ credentials_encrypted: string }>('SELECT credentials_encrypted FROM api_configurations WHERE id = $1', [configId]);
    expect(stored.rows[0]!.credentials_encrypted).toMatch(/^v1\./);
    expect(stored.rows[0]!.credentials_encrypted).not.toContain('test-only-token-123');
    const audit = await t.db.query<{ after: unknown }>("SELECT after FROM audit_logs WHERE action = 'api_config.create'");
    expect(JSON.stringify(audit.rows)).not.toContain('test-only-token-123');
  });

  it('refuses an endpoint that leads to another host, and unknown mapping fields', async () => {
    const r = await t.as('super').post('/api-configs', { name: 'Bad', base_url: baseUrl, endpoint: 'https://evil.example/x', field_mapping: { nonsense: 'a' } });
    expect(r.status).toBe(422);
    const fields = r.body.error.details.map((d: { field: string }) => d.field);
    expect(fields).toEqual(expect.arrayContaining(['body.endpoint']));
  });

  it('test connection reports the record count and field paths, and saves no batch', async () => {
    answer = { status: 200, body: { data: { items: [record()] } } };
    const r = await t.as('super').post(`/api-configs/${configId}/test`);
    expect(r.body.data).toMatchObject({ ok: true, http_status: 200, records_found: 1 });
    expect(r.body.data.field_paths).toEqual(expect.arrayContaining(['batchId', 'course.code', 'dates.start']));
    expect(r.body.data.mapped_preview.external_id).toBe('EXT-1');
    expect(seen.at(-1)).toEqual({ authorization: 'Bearer test-only-token-123', url: '/v1/batches?page_size=500' });
    expect((await t.db.query("SELECT 1 FROM batches WHERE external_id = 'EXT-1'")).rows).toHaveLength(0);
  });

  it('only users with api_config.sync can run a sync', async () => {
    expect((await t.as('user').post(`/api-configs/${configId}/sync`)).status).toBe(403);
  });
});

describe('synchronization', () => {
  it('creates drafts from new records', async () => {
    answer = { status: 200, body: { data: { items: [record(), record({ batchId: 'EXT-2', batchName: 'API Batch 2' })] } } };
    const r = await sync();
    expect(r).toMatchObject({ status: 'SUCCESS', created: 2, updated: 0, skipped: 0 });
    const b = await batchByExternal('EXT-1');
    expect(b).toMatchObject({ status: 'DRAFT', source: 'API', name: 'API Batch 1', batch_quantity: 30, start_date: '2027-01-01', end_date: '2027-03-31' });
    expect(b.field_sources).toMatchObject({ name: 'API', course_id: 'API', start_date: 'API' });
  });

  it('a second identical sync changes nothing (no duplicates)', async () => {
    const r = await sync();
    expect(r).toMatchObject({ status: 'SUCCESS', created: 0, updated: 0, unchanged: 2 });
    expect((await t.db.query("SELECT 1 FROM batches WHERE external_id LIKE 'EXT-%'")).rows).toHaveLength(2);
  });

  it('updates API-filled draft fields, but a value entered by hand becomes a difference for review', async () => {
    const b = await batchByExternal('EXT-1');
    await t.as('admin').patch(`/batches/${b.id}`, { batch_quantity: 32 });
    answer = { status: 200, body: { data: { items: [record({ qty: 35, dates: { start: '04/01/2027', end: '31/03/2027' } }), record({ batchId: 'EXT-2', batchName: 'API Batch 2' })] } } };
    const r = await sync();
    expect(r).toMatchObject({ updated: 1, conflicts: 1 });
    const after = await batchByExternal('EXT-1');
    expect(after).toMatchObject({ start_date: '2027-01-04', batch_quantity: 32 });
    const conflicts = await t.as('admin').get(`/batch-conflicts?batch_id=${b.id}&status=OPEN`);
    expect(conflicts.body.data).toHaveLength(1);
    expect(conflicts.body.data[0]).toMatchObject({ field: 'batch_quantity', local_value: 32, api_value: 35 });

    expect((await sync()).conflicts).toBe(0);
    const accept = await t.as('admin').post(`/batch-conflicts/${conflicts.body.data[0].id}/accept`, { note: 'Client confirmed 35' });
    expect(accept.status).toBe(200);
    expect(accept.body.data.batch_quantity).toBe(35);
    expect(accept.body.data.field_sources.batch_quantity).toBe('API');
  });

  it('each call says what it changed; the list can leave out those that changed nothing', async () => {
    const call = async (over: object) => {
      answer = { status: 200, body: { data: { items: [record({ batchId: 'EXT-LOG', batchName: 'Logged batch', ...over })] } } };
      await sync();
      const list = (await t.as('admin').get('/api-sync-logs?limit=1')).body.data as { id: string; configuration_name: string }[];
      return (await t.as('admin').get(`/api-sync-logs/${list[0]!.id}`)).body.data as { id: string; changes: { action: string; batch_name: string; before: object | null; after: Record<string, unknown> }[] };
    };
    const first = await call({});
    expect(first.changes).toHaveLength(1);
    expect(first.changes[0]).toMatchObject({ action: 'batch.sync_create', batch_name: 'Logged batch', before: null, after: { batch_quantity: 30 } });
    expect(first.changes[0]!.after).not.toHaveProperty('sync_log_id');
    const none = await call({});
    expect(none.changes).toEqual([]);
    const second = await call({ qty: '28' });
    expect(second.changes).toMatchObject([{ action: 'batch.sync_update', before: { batch_quantity: 30 }, after: { batch_quantity: 28 } }]);
    expect((await t.as('admin').patch(`/batches/${(await batchByExternal('EXT-LOG')).id}`, { batch_quantity: 25 })).status).toBe(200);
    const third = await call({ qty: '27' });
    expect(third.changes).toMatchObject([{ action: 'batch_conflict.open', batch_name: 'Logged batch', before: { batch_quantity: 25 }, after: { batch_quantity: 27 } }]);
    const ids = async (q: string) => ((await t.as('admin').get(`/api-sync-logs${q}`)).body.data as { id: string }[]).map((l) => l.id);
    expect(await ids('')).toContain(none.id);
    const changed = await ids('?changes=true');
    expect(changed).toEqual(expect.arrayContaining([first.id, second.id, third.id]));
    expect(changed).not.toContain(none.id);
  });

  it('a dismissed difference is not raised again for the same API value', async () => {
    const b = await batchByExternal('EXT-2');
    await t.as('admin').patch(`/batches/${b.id}`, { name: 'Renamed by hand' });
    answer = { status: 200, body: { data: { items: [record({ qty: 35, dates: { start: '04/01/2027', end: '31/03/2027' } }), record({ batchId: 'EXT-2', batchName: 'API Batch 2' })] } } };
    expect((await sync()).conflicts).toBe(1);
    const open = await t.as('admin').get(`/batch-conflicts?batch_id=${b.id}&status=OPEN`);
    await t.as('admin').post(`/batch-conflicts/${open.body.data[0].id}/dismiss`, { note: 'Our name is correct' });
    expect((await sync()).conflicts).toBe(0);
    expect((await batchByExternal('EXT-2')).name).toBe('Renamed by hand');
  });

  it('an approved batch is never changed by the API; its financial terms can only be dismissed', async () => {
    const b = await batchByExternal('EXT-1');
    const course = await t.db.query<{ id: string }>("SELECT id FROM courses WHERE code = 'SYNC1'");
    await makeFinancialConfig(t, course.rows[0]!.id, 'ANNEXURE_1');
    const early = await t.as('admin').post(`/batches/${b.id}/approve`);
    expect(early.status).toBe(409);
    expect(early.body.message).toBe('This batch is not configured yet. Configure it in Started Courses.');
    expect((await t.as('admin').get(`/batches/${b.id}`)).body.data).toMatchObject({ status: 'DRAFT', configured_at: null, snapshot: null });
    expect((await t.as('super').post(`/lobby/${b.id}/configure`, {})).status).toBe(200);
    /* The connection does not start batches by itself: once configured, a person approves it. */
    expect((await t.as('admin').post(`/batches/${b.id}/approve`)).status).toBe(200);
    answer = { status: 200, body: { data: { items: [record({ qty: 40, dates: { start: '04/01/2027', end: '15/04/2027' } })] } } };
    const r = await sync();
    expect(r.conflicts).toBe(2);
    const after = await batchByExternal('EXT-1');
    expect(after).toMatchObject({ batch_quantity: 35, end_date: '2027-03-31', status: 'APPROVED' });
    const open = (await t.as('admin').get(`/batch-conflicts?batch_id=${b.id}&status=OPEN`)).body.data as { id: string; field: string }[];
    const qty = open.find((c) => c.field === 'batch_quantity')!;
    const end = open.find((c) => c.field === 'end_date')!;
    expect((await t.as('admin').post(`/batch-conflicts/${qty.id}/accept`, { note: 'Try it' })).status).toBe(409);
    const ok = await t.as('admin').post(`/batch-conflicts/${end.id}/accept`, { note: 'Extended by the client' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.milestones.map((m: { expected_date: string }) => m.expected_date)).toEqual(['2027-01-04', '2027-04-15', '2027-07-14']);
  });

  it('skips bad records and keeps the good ones (partial)', async () => {
    answer = {
      status: 200,
      body: {
        data: {
          items: [
            record({ batchId: 'EXT-3', batchName: 'Good', qty: 20 }),
            record({ batchId: 'EXT-3', batchName: 'Repeated' }),
            record({ batchId: undefined }),
            record({ batchId: 'EXT-4', batchName: 'Bad date', dates: { start: '2027-13-45', end: '31/03/2027' }, course: { code: 'NOPE' } }),
          ],
        },
      },
    };
    const r = await sync();
    expect(r).toMatchObject({ status: 'PARTIAL', created: 2, skipped: 2 });
    const messages = r.errors.map((e) => `${e.record}|${e.level}|${e.message}`);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^EXT-3\|skipped\|The same batch id appears more than once/),
        expect.stringMatching(/^#3\|skipped\|The record has no value in "[^"]+", the field entered as the batch id/),
        expect.stringMatching(/^EXT-4\|warning\|start_date "2027-13-45" is not a date/),
        expect.stringMatching(/^EXT-4\|warning\|Course "NOPE" not found/),
      ]),
    );
    expect(await batchByExternal('EXT-4')).toMatchObject({ status: 'DRAFT', course_id: null, start_date: null, end_date: '2027-03-31' });
  });

  it('does not take a batch entered by hand for the same one because of its name (Q-26): it says so, once', async () => {
    const course = await t.db.query<{ id: string; program_id: string }>("SELECT id, program_id FROM courses WHERE code = 'SYNC1'");
    const manual = await t.as('admin').post('/batches', {
      program_id: course.rows[0]!.program_id,
      course_id: course.rows[0]!.id,
      name: 'Hand Batch',
      batch_quantity: 15,
      start_date: '2027-02-01',
      end_date: '2027-04-30',
      annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
    });
    answer = { status: 200, body: { data: { items: [record({ batchId: 'EXT-9', batchName: 'Hand Batch', qty: 16, dates: { start: '01/02/2027', end: '30/04/2027' } })] } } };
    const r = await sync();
    expect(r).toMatchObject({ created: 1, updated: 0, skipped: 0, conflicts: 0 });
    expect(r.errors).toEqual([expect.objectContaining({ record: 'EXT-9', level: 'warning', message: expect.stringMatching(/entered by hand has the same course and name/) })]);
    expect((await batchByExternal('EXT-9')).id).not.toBe(manual.body.data.id);
    const kept = await t.db.query('SELECT external_id, batch_quantity, source FROM batches WHERE id = $1', [manual.body.data.id]);
    expect(kept.rows[0]).toEqual({ external_id: null, batch_quantity: 15, source: 'MANUAL' });
    expect(await sync()).toMatchObject({ status: 'SUCCESS', created: 0, unchanged: 1 });
  });

  it('a batch is its batch id: two ids with one name are two batches, one id with another name is the same batch', async () => {
    const same = [record({ batchId: 'EXT-20', batchName: 'Shared name' }), record({ batchId: 'EXT-21', batchName: 'Shared name' })];
    answer = { status: 200, body: { data: { items: same } } };
    expect(await sync()).toMatchObject({ status: 'SUCCESS', created: 2, skipped: 0 });
    const before = await batchByExternal('EXT-21');
    answer = { status: 200, body: { data: { items: [same[0], record({ batchId: 'EXT-21', batchName: 'Renamed' })] } } };
    expect(await sync()).toMatchObject({ created: 0, updated: 1, unchanged: 1 });
    expect(await batchByExternal('EXT-21')).toMatchObject({ id: before.id, name: 'Renamed' });
    await expect(t.db.query("INSERT INTO batches (source, external_id) VALUES ('API', 'EXT-20')")).rejects.toThrow(/uq_batches_external/);
  });

  it('a batch entered by hand still cannot repeat a name of its course, by hand or from the API', async () => {
    const course = await t.db.query<{ id: string; program_id: string }>("SELECT id, program_id FROM courses WHERE code = 'SYNC1'");
    const enter = async (name: string) =>
      t.as('admin').post('/batches', {
        program_id: course.rows[0]!.program_id, course_id: course.rows[0]!.id, name, batch_quantity: 15, start_date: '2027-02-01', end_date: '2027-04-30',
        annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
      });
    expect((await enter('shared NAME')).status).toBe(409);
    expect((await enter('hand batch')).status).toBe(409);
    const other = await enter('Only by hand');
    expect(other.status).toBe(201);
    expect((await t.as('admin').patch(`/batches/${other.body.data.id}`, { name: 'Shared name' })).status).toBe(409);
  });

  it('a failing API is logged as failed and changes nothing', async () => {
    answer = { status: 500, body: { error: 'boom' } };
    const r = await sync();
    expect(r).toMatchObject({ status: 'FAILED', error_message: 'The API answered with HTTP 500' });
    answer = { status: 200, body: 'not json' };
    expect((await sync()).error_message).toBe('The API answer is not JSON');
    answer = { status: 200, body: { data: {} } };
    expect((await sync()).error_message).toBe('No list of records at "data.items" in the API answer');
    const cfg = await t.as('admin').get(`/api-configs/${configId}`);
    expect(cfg.body.data.last_status).toBe('FAILED');
    const logs = await t.as('admin').get(`/api-configs/${configId}/sync-logs`);
    expect(logs.body.data[0].status).toBe('FAILED');
    const one = await t.as('admin').get(`/api-sync-logs/${logs.body.data[0].id}`);
    expect(one.body.data.error_message).toMatch(/data.items/);
  });

  it('manual entry still works while the API is down', async () => {
    const course = await t.db.query<{ id: string; program_id: string }>("SELECT id, program_id FROM courses WHERE code = 'SYNC1'");
    const r = await t.as('admin').post('/batches', {
      program_id: course.rows[0]!.program_id,
      course_id: course.rows[0]!.id,
      name: 'Entered while API is down',
      batch_quantity: 12,
      start_date: '2027-02-01',
      end_date: '2027-04-30',
      annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
    });
    expect(r.status).toBe(201);
  });
});
