import express, { type Express } from 'express';
import request from 'supertest';
import { afterAll, expect } from 'vitest';
import { createApp } from '../../src/app';
import { one, pgliteDatabase, rows, useDatabase, type Database } from '../../src/db/database';
import { migrate } from '../../src/db/migrate';
import { setToday } from '../../src/lib/dates';
import { hashPassword } from '../../src/lib/secrets';
import { issueSession } from '../../src/lib/tokens';
import { dropSchemas, postgresSchema } from './postgres';

/*
 * A fresh PGlite database in memory per test file (no server, no credentials), migrated, with one user per default role.
 * The password is a test-only value. With `npm run test:pg` it is a schema in the PostgreSQL test database instead (postgres.ts).
 */
afterAll(dropSchemas);

/*
 * Every activity leaves an audit row (PRD §23, OPEN_QUESTIONS Q-70): whatever a test file made the API do successfully, other than
 * read, has one with the id of its request. A file that resets the data, and with it the log, is left out.
 */
const done: { db: Database; id: string; what: string }[] = [];
afterAll(async () => {
  for (const db of new Set(done.map((d) => d.db))) {
    if (await one("SELECT 1 AS x FROM audit_logs WHERE action = 'system.reset_test_data' LIMIT 1", [], db)) continue;
    const logged = new Set((await rows<{ request_id: string }>('SELECT DISTINCT request_id FROM audit_logs WHERE request_id IS NOT NULL', [], db)).map((r) => r.request_id));
    expect(done.filter((d) => d.db === db && !logged.has(d.id)).map((d) => d.what), 'done without an audit row').toEqual([]);
  }
});

export const TEST_PASSWORD = 'test-only-Passw0rd';

export const ROLES = {
  super: 'Super Admin',
  admin: 'Invoicing Admin',
  user: 'Invoicing User',
  payment: 'Payment Management User',
  management: 'Higher Authority / Management',
} as const;
export type RoleKey = keyof typeof ROLES;

export interface TestContext {
  db: Database;
  app: Express;
  users: Record<RoleKey, { id: string; email: string; token: string }>;
  as: (who: RoleKey | string) => Client;
}

export interface Client {
  get: (url: string) => request.Test;
  post: (url: string, body?: object) => request.Test;
  put: (url: string, body?: object) => request.Test;
  patch: (url: string, body?: object) => request.Test;
  delete: (url: string, body?: object) => request.Test;
}

const PREFIX = '/api/v1';

export async function createTestContext(): Promise<TestContext> {
  setToday('2026-12-18');
  const db = process.env.TEST_DATABASE === 'postgres' ? await postgresSchema() : await pgliteDatabase();
  await migrate(db);
  useDatabase(db);
  const app = express();
  app.use((req, res, next) => {
    res.on('finish', () => {
      if (req.method !== 'GET' && res.statusCode < 300) done.push({ db, id: String(res.getHeader('X-Request-Id')), what: `${req.method} ${req.originalUrl}` });
    });
    next();
  });
  app.use(createApp());
  const hash = await hashPassword(TEST_PASSWORD);
  const users = {} as TestContext['users'];
  for (const [key, role] of Object.entries(ROLES) as [RoleKey, string][]) {
    const email = `${key}@test.local`;
    const u = (await one<{ id: string; password_changed_at: Date }>(
      `INSERT INTO users (name, email, password_hash, role_id) SELECT $1, $2, $3, id FROM roles WHERE name = $4 RETURNING id, password_changed_at`,
      [`Test ${key}`, email, hash, role],
      db,
    ))!;
    users[key] = { id: u.id, email, token: issueSession(u.id, u.password_changed_at).token };
  }
  const as = (who: RoleKey | string): Client => {
    const token = who in users ? users[who as RoleKey].token : who;
    const auth = (t: request.Test) => t.set('Authorization', `Bearer ${token}`);
    const agent = request(app);
    return {
      get: (url) => auth(agent.get(PREFIX + url)),
      /* Without a body nothing is sent, so a multipart upload can use .field() / .attach(). */
      post: (url, body) => (body ? auth(agent.post(PREFIX + url)).send(body) : auth(agent.post(PREFIX + url))),
      put: (url, body) => auth(agent.put(PREFIX + url)).send(body ?? {}),
      patch: (url, body) => auth(agent.patch(PREFIX + url)).send(body ?? {}),
      delete: (url, body) => auth(agent.delete(PREFIX + url)).send(body ?? {}),
    };
  };
  return { db, app, users, as };
}

export const anonymous = (app: Express) => ({
  get: (url: string) => request(app).get(PREFIX + url),
  post: (url: string, body?: object) => request(app).post(PREFIX + url).send(body ?? {}),
});

/* ── Builders ──────────────────────────────────────────────────────────────────────────────────────────────────────── */
export async function annexureId(db: Database, code: 'ANNEXURE_1' | 'ANNEXURE_2'): Promise<string> {
  return (await one<{ id: string }>('SELECT id FROM annexure_types WHERE code = $1', [code], db))!.id;
}

let seq = 0;
export async function makeCourse(t: TestContext, over: { programName?: string; courseName?: string; code?: string } = {}) {
  seq += 1;
  const program = await t.as('super').post('/programs', { name: over.programName ?? `Program ${seq}` });
  if (program.status !== 201) throw new Error(`program: ${JSON.stringify(program.body)}`);
  const course = await t.as('super').post('/courses', {
    program_id: program.body.data.id,
    name: over.courseName ?? `Course ${seq}`,
    code: over.code ?? `C${seq}`,
    duration_value: 3,
    duration_unit: 'MONTHS',
  });
  if (course.status !== 201) throw new Error(`course: ${JSON.stringify(course.body)}`);
  return { programId: program.body.data.id as string, courseId: course.body.data.id as string };
}

/* An active financial configuration (test rate, not a real bid rate). */
export async function makeFinancialConfig(
  t: TestContext,
  courseId: string,
  annexure: 'ANNEXURE_1' | 'ANNEXURE_2',
  over: Record<string, unknown> = {},
) {
  const created = await t.as('super').post('/financial-configs', {
    course_id: courseId,
    annexure_type_id: await annexureId(t.db, annexure),
    fee_per_student: '10000.00',
    fee_includes_gst: annexure === 'ANNEXURE_2',
    gst_rate: '18',
    effective_from: '2026-11-13',
    ...over,
  });
  if (created.status !== 201) throw new Error(`financial config: ${JSON.stringify(created.body)}`);
  const activated = await t.as('super').post(`/financial-configs/${created.body.data.id}/activate`, {});
  if (activated.status !== 200) throw new Error(`activate: ${JSON.stringify(activated.body)}`);
  return created.body.data.id as string;
}

/* What every invoice prints, so that a batch can be invoiced; tests/invoice-references.test.ts is about a batch without them. */
export const REFERENCES = { engagement_order: 'TEST/WO/00 dated 01/12/2026', client_po_number: 'TEST/PO/0', client_po_date: '2026-12-01' };
export const NO_REFERENCES = { engagement_order: null, client_po_number: null, client_po_date: null };

export async function makeBatch(t: TestContext, ids: { programId: string; courseId: string }, annexure: 'ANNEXURE_1' | 'ANNEXURE_2', over: Record<string, unknown> = {}) {
  seq += 1;
  const r = await t.as('super').post('/batches', {
    program_id: ids.programId,
    course_id: ids.courseId,
    name: `Batch ${seq}`,
    batch_quantity: 30,
    start_date: '2027-01-01',
    end_date: '2027-03-31',
    annexure_type_id: await annexureId(t.db, annexure),
    ...REFERENCES,
    ...over,
  });
  if (r.status !== 201) throw new Error(`batch: ${JSON.stringify(r.body)}`);
  return r.body.data.id as string;
}

/* Course + financial configuration + approved batch with milestones. */
export async function approvedBatch(t: TestContext, annexure: 'ANNEXURE_1' | 'ANNEXURE_2', over: Record<string, unknown> = {}) {
  const ids = await makeCourse(t);
  await makeFinancialConfig(t, ids.courseId, annexure);
  const batchId = await makeBatch(t, ids, annexure, over);
  const r = await t.as('super').post(`/batches/${batchId}/approve`);
  if (r.status !== 200) throw new Error(`approve: ${JSON.stringify(r.body)}`);
  return { ...ids, batchId };
}

export const milestonesOf = async (t: TestContext, batchId: string) =>
  (await t.as('super').get(`/batches/${batchId}/milestones`)).body.data as {
    id: string;
    code: string;
    status: string;
    can_generate: boolean;
    blockers: string[];
    expected_date: string;
    invoice_quantity: number;
    percentage: string;
  }[];
