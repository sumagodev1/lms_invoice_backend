import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { useDatabase, type Database, type Db } from '../src/db/database';
import { runJob, jobOf } from '../src/jobs/jobs';
import { setToday } from '../src/lib/dates';
import { apis } from '../src/routes';
import { annexureId, anonymous, approvedBatch, createTestContext, makeCourse, milestonesOf, TEST_PASSWORD, type TestContext } from './helpers/app';

/*
 * What holds for the whole module, not for one screen: every endpoint is protected, writes on a batch lock it first, numbers are
 * never given twice, and the jobs can run again at any time (PRD §3, §16, §19, §23).
 *
 * PGlite runs one transaction at a time, so real interleaving cannot happen with `npm test`. What is checked instead is what makes
 * it safe on PostgreSQL: the order in which each transaction takes its row locks. `npm run test:pg` runs this file on PostgreSQL,
 * where the requests sent together here do interleave.
 */
let t: TestContext;
const ID = '00000000-0000-4000-8000-000000000000';

beforeAll(async () => {
  t = await createTestContext();
  const must = async (p: PromiseLike<{ status: number; body: unknown }>) => {
    const r = await p;
    if (r.status >= 300) throw new Error(JSON.stringify(r.body));
    return r.body as { data: { id: string } };
  };
  await must(t.as('super').post('/company-profiles', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune', state: 'Maharashtra', state_code: '27' }));
  await must(t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai', state: 'Maharashtra', state_code: '27' }));
});
afterAll(() => setToday('2026-12-18'));

describe('every endpoint is protected by the server (BR-24, PRD §3)', () => {
  const endpoints = apis().flatMap((a) => a.endpoints);
  const name = (e: { method: string; path: string }) => `${e.method.toUpperCase()} ${e.path}`;
  const url = (path: string) => path.replace(/:[a-z_]+/gi, ID);
  type Verb = 'get' | 'post' | 'put' | 'patch' | 'delete';

  it('only signing in is public, and only a user\'s own account and notifications need no permission', () => {
    expect(endpoints.filter((e) => e.auth === 'public').map(name)).toEqual(['POST /auth/login']);
    /* Each notification is given only to whom has the permission it is for (notifications.service.ts). */
    expect(endpoints.filter((e) => e.auth === 'user' && !e.can).map(name).sort()).toMatchInlineSnapshot(`
      [
        "GET /auth/me",
        "GET /notifications",
        "GET /notifications/unread",
        "GET /permissions",
        "GET /settings",
        "POST /auth/change-password",
        "POST /notifications/read",
      ]
    `);
  });

  it('refuses every other endpoint without a session (401) and to a user whose role grants nothing (403)', async () => {
    const role = await t.as('super').post('/roles', { name: 'Nothing', permissions: [] });
    expect(role.status).toBe(201);
    const user = await t.as('super').post('/users', { name: 'No Access', email: 'none@test.local', password: TEST_PASSWORD, role_id: role.body.data.id });
    expect(user.status).toBe(201);
    const login = await anonymous(t.app).post('/auth/login', { email: 'none@test.local', password: TEST_PASSWORD });
    const none = t.as(login.body.data.token as string);
    const wrong: string[] = [];
    for (const e of endpoints) {
      if (e.auth === 'public') continue;
      const signedOut = await t.as('not-a-session')[e.method as Verb](url(e.path));
      if (signedOut.status !== 401) wrong.push(`${name(e)} signed out: ${signedOut.status}`);
      if (!e.can) continue;
      const refused = await none[e.method as Verb](url(e.path));
      if (refused.status !== 403) wrong.push(`${name(e)} without permission: ${refused.status}`);
    }
    expect(wrong).toEqual([]);
    expect(endpoints.length).toBeGreaterThan(100);
  }, 120_000);
});

describe('versions made at the same moment', () => {
  const together = (n: number, work: () => PromiseLike<{ status: number; body: { data: { id: string; version: number } } }>) =>
    Promise.all(Array.from({ length: n }, async () => work()));
  const expectNext = (list: { status: number; body: { data: { version: number } } }[], first: number) => {
    expect(list.map((r) => r.status)).toEqual(list.map(() => 201));
    expect(list.map((r) => r.body.data.version).sort((a, b) => a - b)).toEqual(list.map((_r, i) => first + i));
  };

  it('every new fee, milestone configuration and PO template version gets its own number', async () => {
    const { courseId } = await makeCourse(t);
    const annexure = await annexureId(t.db, 'ANNEXURE_2');
    const fee = () => t.as('super').post('/financial-configs', { course_id: courseId, annexure_type_id: annexure, fee_per_student: '10000.00', fee_includes_gst: true, gst_rate: '18', effective_from: '2030-01-01' });
    const fees = await together(6, fee);
    expectNext(fees, 1);
    expectNext(await together(6, () => t.as('super').post(`/financial-configs/${fees[0]!.body.data.id}/new-version`)), 7);

    const items = [{ sequence: 1, code: 'M1', name: 'All', percentage: '100', eligibility_type: 'COMMENCEMENT', eligibility_condition: 'Test condition', date_method: 'START_DATE' }];
    const set = () => t.as('super').post('/milestone-configs', { annexure_type_id: annexure, course_id: courseId, name: 'Own milestones', effective_from: '2030-01-01', items });
    const sets = await together(6, set);
    expectNext(sets, 1);
    expectNext(await together(6, () => t.as('super').post(`/milestone-configs/${sets[0]!.body.data.id}/new-version`)), 7);

    const template = await t.as('super').post('/po-templates', {
      code: 'TOGETHER', name: 'Template', content: { company_name: 'Test Vendor Pvt Ltd', company_address: 'Pune', number_format: 'T/{FY}/{SEQ:4}', recipient_name: 'Partner', recipient_address: 'Nashik' },
    });
    expect(template.status).toBe(201);
    expectNext(await together(6, () => t.as('super').post(`/po-templates/${template.body.data.id}/versions`, {})), 2);
  });
});

/* Records, for each transaction, the rows it locks or changes, in order. */
function recordLocks(db: Database): { db: Database; transactions: string[][] } {
  const transactions: string[][] = [];
  const note = (seen: string[], sql: string) => {
    let s = sql.replace(/\s+/g, ' ').trim();
    /* A select inside the statement locks nothing: only its own FROM counts. */
    while (/\([^()]*\)/.test(s)) s = s.replace(/\([^()]*\)/g, '');
    const table = /FOR UPDATE/.test(s) ? /\bFROM ([a-z_]+)/.exec(s)?.[1] : /^UPDATE ([a-z_]+)/.exec(s)?.[1];
    if (table) seen.push(table);
  };
  return {
    transactions,
    db: {
      ...db,
      transaction: (work) =>
        db.transaction((tx) => {
          const seen: string[] = [];
          transactions.push(seen);
          const spy: Db = {
            query: (sql, params) => {
              note(seen, sql);
              return tx.query(sql, params);
            },
            exec: (sql) => tx.exec(sql),
          };
          return work(spy);
        }),
    },
  };
}

describe('a batch is locked before anything that belongs to it', () => {
  const OF_A_BATCH = ['batch_milestones', 'milestone_verifications', 'invoices', 'batch_sync_conflicts'];

  it('in every kind of write, so two of them never wait for each other and none decides on old values', async () => {
    const recorded = recordLocks(t.db);
    useDatabase(recorded.db);
    const done: { what: string; locks: string[] }[] = [];
    const run = async (what: string, p: () => PromiseLike<{ status: number; body: { data: unknown } }>) => {
      const from = recorded.transactions.length;
      const r = await p();
      if (r.status >= 300) throw new Error(`${what}: ${JSON.stringify(r.body)}`);
      for (const locks of recorded.transactions.slice(from)) done.push({ what, locks });
      return r.body.data as { id: string };
    };
    try {
      setToday('2027-02-16');
      const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
      const [m1, m2, m3] = (await milestonesOf(t, batchId)) as unknown as [{ id: string }, { id: string }, { id: string }];
      const v = await run('submit verification', () => t.as('user').post(`/batches/${batchId}/verifications`, { kind: 'COMMENCEMENT', event_date: '2027-01-02' }));
      await run('approve verification', () => t.as('admin').post(`/verifications/${v.id}/approve`, {}));
      await run('change quantity', () => t.as('user').patch(`/batch-milestones/${m1.id}/invoice-quantity`, { quantity: 28, reason: 'Two dropped out' }));
      const inv = await run('generate invoice', () => t.as('user').post(`/batch-milestones/${m1.id}/invoices`));
      const pay = await run('add payment', () => t.as('payment').post(`/invoices/${inv.id}/payments`, { amount: 1000, payment_date: '2027-02-16', payment_mode: 'NEFT' }));
      await run('reverse payment', () => t.as('admin').post(`/payments/${pay.id}/reverse`, { reason: 'Wrong invoice' }));
      await run('cancel invoice', () => t.as('admin').post(`/invoices/${inv.id}/cancel`, { reason: 'Wrong quantity' }));
      await run('withdraw verification', () => t.as('admin').post(`/verifications/${v.id}/withdraw`, { reason: 'Entered by mistake' }));
      await run('mark not eligible', () => t.as('admin').post(`/batch-milestones/${m3.id}/not-eligible`, { reason: 'Placement not reached' }));
      await run('change quantity again', () => t.as('user').patch(`/batch-milestones/${m2.id}/invoice-quantity`, { quantity: 29, reason: 'One dropped out' }));
      setToday('2027-03-20');
      await runJob(jobOf('milestone-refresh')!);
      done.push(...recorded.transactions.slice(-1).map((locks) => ({ what: 'refresh job', locks })));
      const conflict = (await t.db.query<{ id: string }>(
        `INSERT INTO batch_sync_conflicts (batch_id, field, local_value, api_value) VALUES ($1, 'name', '"a"', '"b"') RETURNING id`,
        [batchId],
      )).rows[0]!;
      await run('dismiss difference', () => t.as('admin').post(`/batch-conflicts/${conflict.id}/dismiss`, { note: 'Ours is right' }));
    } finally {
      useDatabase(t.db);
      setToday('2026-12-18');
    }
    const wrong = done.filter(({ locks }) => {
      const child = locks.findIndex((x) => OF_A_BATCH.includes(x));
      const batch = locks.indexOf('batches');
      return child >= 0 && (batch < 0 || batch > child);
    });
    expect(wrong).toEqual([]);
    expect(done.filter((d) => d.locks.includes('batches')).length).toBeGreaterThanOrEqual(12);
  });
});

describe('numbers and duplicates (PRD §16)', () => {
  it('requests sent together get one invoice for a milestone, and consecutive numbers for different ones', async () => {
    setToday('2027-02-16');
    try {
      const milestones: string[] = [];
      for (let i = 0; i < 4; i++) {
        const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
        const v = await t.as('user').post(`/batches/${batchId}/verifications`, { kind: 'COMMENCEMENT', event_date: '2027-01-02' });
        await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {});
        milestones.push((await milestonesOf(t, batchId))[0]!.id);
      }
      const same = await Promise.all(Array.from({ length: 5 }, () => t.as('user').post(`/batch-milestones/${milestones[0]}/invoices`)));
      expect(same.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
      const rest = await Promise.all(milestones.slice(1).map((id) => t.as('user').post(`/batch-milestones/${id}/invoices`)));
      const numbers = [...same.filter((r) => r.status === 201), ...rest].map((r) => Number(/(\d+)$/.exec(r.body.data.invoice_number as string)![1])).sort((a, b) => a - b);
      expect(numbers).toEqual([0, 1, 2, 3].map((i) => numbers[0]! + i));
    } finally {
      setToday('2026-12-18');
    }
  });
});

describe('scheduled jobs (PRD §19)', () => {
  it('run again without changing anything, and move milestones on when the date does', async () => {
    const job = jobOf('milestone-refresh')!;
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1');
    await runJob(job);
    const audits = async () => (await t.db.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_logs')).rows[0]!.n;
    const before = await audits();
    const again = await runJob(job);
    expect(again).toMatchObject({ ran: true, status: 'SUCCESS', summary: { milestones_changed: 0, failed: 0 } });
    expect(await audits()).toBe(before);
    expect((await milestonesOf(t, batchId))[0]!.status).toBe('UPCOMING');
    setToday('2027-01-02');
    try {
      await runJob(job);
      expect((await milestonesOf(t, batchId))[0]!.status).toBe('DUE');
      /* Not invoiced by a job: issuing an invoice stays a user's action. */
      expect((await t.db.query('SELECT 1 FROM invoices WHERE batch_id = $1', [batchId])).rows).toEqual([]);
    } finally {
      setToday('2026-12-18');
    }
  });

  it('never run twice at once', async () => {
    let release!: () => void;
    const slow = { key: 'test-slow', label: 'Slow', everyMinutes: 1, maxSeconds: 60, run: () => new Promise<Record<string, unknown>>((r) => (release = () => r({}))) };
    const first = runJob(slow);
    while (!release) await new Promise((r) => setTimeout(r, 5));
    expect(await runJob(slow)).toEqual({ ran: false });
    release();
    expect(await first).toMatchObject({ ran: true, status: 'SUCCESS' });
  });
});
