/*
 * Tries the module on a PostgreSQL test database (docs/QA_PHASE8.md). Only a database on this computer whose name ends in _test.
 *
 *   npm run pg:look      what is in the database; the connection is read-only, nothing can be written
 *   npm run pg:check     after db:migrate and admin:create: made-up data through the API, then requests sent at the same moment
 *   npm run pg:rehearse  the same check on PGlite in memory, without any server
 *
 * pg:check writes invented records that cannot be removed one by one (issued documents never can): drop the database afterwards.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const command = process.argv[2];
const rehearse = command === 'rehearse';
if (rehearse) Object.assign(process.env, { DB_DRIVER: 'pglite', PGLITE_DIR: '', STORAGE_DIR: 'storage/pg-rehearsal' });
Object.assign(process.env, { JOBS_ENABLED: 'false', LOG_LEVEL: 'silent', RATE_LIMIT_MAX: '100000', AUTH_RATE_LIMIT_MAX: '1000', BCRYPT_ROUNDS: '10' });

type Json = Record<string, unknown> & { id: string };
type Who = 'super' | 'admin' | 'user' | 'payment';
interface Answer {
  status: number;
  message: string;
  data: Json;
}

const COUNTS = `SELECT c.relname AS name, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::int AS n
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname = 'public' ORDER BY 1`;

async function look() {
  const { env } = await import('../src/config/env');
  const { assertTestDatabase } = await import('../tests/helpers/postgres');
  assertTestDatabase(env.DB_HOST ?? '', env.DB_NAME ?? '');
  process.env.PGOPTIONS = '-c default_transaction_read_only=on';
  const { pgDatabase } = await import('../src/db/database');
  const db = pgDatabase({ host: env.DB_HOST!, port: env.DB_PORT, user: env.DB_USER!, password: env.DB_PASSWORD!, database: env.DB_NAME!, ssl: env.DB_SSL, max: 1 });
  try {
    const about = (await db.query(`SELECT current_database() AS database, current_user AS "user", current_setting('server_version') AS version, pg_encoding_to_char(encoding) AS encoding,
      datcollate AS collation, current_setting('TimeZone') AS timezone, current_setting('default_transaction_read_only') AS read_only FROM pg_database WHERE datname = current_database()`)).rows[0];
    console.log(about);
    const found = (await db.query<{ schema: string; kind: string; n: number }>(`SELECT n.nspname AS schema, c.relkind::text AS kind, count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' GROUP BY 1, 2 ORDER BY 1, 2`)).rows;
    const schemas = (await db.query<{ name: string }>(`SELECT nspname AS name FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname NOT IN ('information_schema', 'public')`)).rows;
    if (!found.length && !schemas.length) console.log('EMPTY: no tables, views, sequences or schemas of anyone.');
    else {
      console.log('NOT EMPTY:', found, schemas.map((s) => s.name));
      process.exitCode = 2;
    }
  } finally {
    await db.close();
  }
}

async function run() {
  const { env } = await import('../src/config/env');
  const { connect, describe } = await import('../src/db/connect');
  const { migrate, pending } = await import('../src/db/migrate');
  const { one, rows } = await import('../src/db/database');
  const { createApp } = await import('../src/app');
  const { addDays, today } = await import('../src/lib/dates');
  const { hashPassword } = await import('../src/lib/secrets');
  const { issueSession } = await import('../src/lib/tokens');
  const { runJob, jobOf } = await import('../src/jobs/jobs');
  const { dec } = await import('../src/lib/money');
  if (!rehearse) (await import('../tests/helpers/postgres')).assertTestDatabase(env.DB_HOST ?? '', env.DB_NAME ?? '');

  let db = await connect();
  console.log(`Database: ${describe()}`);
  if (rehearse) {
    await migrate(db);
    await db.query(`INSERT INTO users (name, email, password_hash, role_id) SELECT 'Rehearsal', 'super@check.invalid', $1, id FROM roles WHERE is_super`, [await hashPassword(randomBytes(12).toString('hex'))]);
  }
  if ((await pending(db)).length) throw new Error('Run `npm run db:migrate` first.');
  if ((await one<{ n: number }>('SELECT count(*)::int AS n FROM batches'))!.n) throw new Error('There are batches here already. This check needs a database of its own, and runs once.');
  const counted = async () => (rehearse ? new Map<string, number>() : new Map((await rows<{ name: string; n: number }>(COUNTS)).map((r) => [r.name, r.n])));
  const before = await counted();

  const server = http.createServer(createApp());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const tokens = {} as Record<Who, string>;
  const raw = (who: Who | null, method: string, url: string, body?: unknown) =>
    fetch(base + url, { method, headers: { ...(who ? { Authorization: `Bearer ${tokens[who]}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const unexpected: string[] = [];
  const ask = async (who: Who | null, method: string, url: string, body?: unknown): Promise<Answer> => {
    const r = await raw(who, method, url, body);
    const json = (await r.json()) as { message: string; data: Json; error?: unknown };
    if (r.status >= 500) unexpected.push(`${method} ${url}: ${r.status} ${json.message}`);
    return { status: r.status, message: json.message, data: json.data };
  };
  const must = async <T = Json>(who: Who | null, method: string, url: string, body?: unknown): Promise<T> => {
    const r = await ask(who, method, url, body);
    if (r.status >= 300) throw new Error(`${method} ${url}: ${r.status} ${r.message}`);
    return r.data as unknown as T;
  };

  const failed: string[] = [];
  const check = (what: string, got: unknown, wanted: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(wanted);
    console.log(`  ${ok ? 'ok   ' : 'WRONG'} ${what}${ok ? '' : `: got ${JSON.stringify(got)}, wanted ${JSON.stringify(wanted)}`}`);
    if (!ok) failed.push(what);
  };
  const tally = (list: Answer[]) => Object.fromEntries([...new Set(list.map((r) => r.status))].sort().map((s) => [s, list.filter((r) => r.status === s).length]));
  const together = <T>(n: number, work: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_x, i) => work(i)));

  try {
    console.log('\n1. Made-up data through the API');
    const first = (await one<{ id: string; password_changed_at: Date }>('SELECT u.id, u.password_changed_at FROM users u JOIN roles r ON r.id = u.role_id WHERE r.is_super ORDER BY u.created_at LIMIT 1'))!;
    tokens.super = issueSession(first.id, first.password_changed_at).token;
    /* The other sign-ins of the check: a new random password each run, shown nowhere. */
    const password = `${randomBytes(12).toString('hex')}Aa1`;
    const roles = await must<(Json & { name: string })[]>('super', 'GET', '/roles');
    for (const [who, role] of [['admin', 'Invoicing Admin'], ['user', 'Invoicing User'], ['payment', 'Payment Management User']] as [Who, string][]) {
      await must('super', 'POST', '/users', { name: `Check ${role}`, email: `${who}@check.invalid`, password, role_id: roles.find((r) => r.name === role)!.id });
      tokens[who] = (await must<{ token: string }>(null, 'POST', '/auth/login', { email: `${who}@check.invalid`, password })).token;
    }
    check('signing in with a wrong password is refused', (await ask(null, 'POST', '/auth/login', { email: 'admin@check.invalid', password: 'wrong-password-1' })).status, 401);

    const T = today();
    const day = (n: number) => addDays(T, n);
    const annexures = await must<(Json & { code: string })[]>('super', 'GET', '/annexure-types');
    const annexure = (n: 1 | 2) => annexures.find((a) => a.code === `ANNEXURE_${n}`)!.id;
    await must('super', 'POST', '/company-profiles', { name: 'Check Training Pvt Ltd', address: '1 Example Road, Pune', state: 'Maharashtra', state_code: '27' });
    await must('super', 'POST', '/clients', { name: 'Check Client', billing_address: '2 Example Street, Mumbai', state: 'Maharashtra', state_code: '27' });
    const program = (await must('super', 'POST', '/programs', { name: 'Check Program', code: 'CHK' })).id;
    const course = async (name: string, code: string, annex: 1 | 2, fee: string) => {
      const c = (await must('super', 'POST', '/courses', { program_id: program, name, code, duration_value: 1, duration_unit: 'MONTHS' })).id;
      const f = await must('super', 'POST', '/financial-configs', { course_id: c, annexure_type_id: annexure(annex), fee_per_student: fee, fee_includes_gst: annex === 2, gst_rate: '18', effective_from: day(-60) });
      await must('super', 'POST', `/financial-configs/${f.id}/activate`, {});
      return c;
    };
    const one1 = await course('Course ₹ एक', 'ONE', 1, '20000.00');
    const two = await course('Course Two', 'TWO', 2, '16000.00');
    const template = await must<Json & { versions: Json[] }>('super', 'POST', '/po-templates', {
      code: 'CHECK', name: 'Check PO',
      content: { company_name: 'Check Training Pvt Ltd', company_address: '1 Example Road, Pune', number_format: 'CHK/PO/{FY}/{SEQ:4}', recipient_name: 'Check Partner', recipient_address: '3 Example Lane, Nashik', show_financial_details: true, show_gst: true, show_milestone_schedule: true, signatory_name: 'A. Signatory', signatory_designation: 'Director' },
    });
    await must('super', 'POST', `/po-template-versions/${template.versions[0]!.id}/activate`, {});

    /* The default milestones start on the day of the Annexure-I agreement; a batch cannot start before. */
    const starts = (await must<{ effective_from: string }[]>('super', 'GET', '/milestone-configs')).map((m) => m.effective_from).sort().at(-1)!;
    const START = day(-30) < starts ? starts : day(-30);
    const END = day(-1);
    const batchBody = (c: string, annex: 1 | 2, name: string, quantity: number) => ({ program_id: program, course_id: c, name, batch_quantity: quantity, approved_quantity: quantity, start_date: START, end_date: END, annexure_type_id: annexure(annex) });
    const verified = async (c: string, annex: 1 | 2, name: string, quantity: number, ...kinds: string[]) => {
      const id = (await must('admin', 'POST', '/batches', batchBody(c, annex, name, quantity))).id;
      await must('admin', 'POST', `/batches/${id}/approve`);
      for (const kind of kinds) {
        const v = await must('user', 'POST', `/batches/${id}/verifications`, { kind, event_date: kind === 'COMMENCEMENT' ? START : END });
        await must('admin', 'POST', `/verifications/${v.id}/approve`, {});
      }
      return { id, milestones: await must<(Json & { code: string; status: string })[]>('user', 'GET', `/batches/${id}/milestones`) };
    };
    const generate = (m: string) => ask('user', 'POST', `/batch-milestones/${m}/invoices`);
    const pay = (id: string, amount: string) => ask('payment', 'POST', `/invoices/${id}/payments`, { amount, payment_date: T, payment_mode: 'NEFT', transaction_reference: 'CHECK' });
    const money = (o: Json, ...keys: string[]) => keys.map((k) => o[k]);
    const invoiceOf = (id: string) => must('user', 'GET', `/invoices/${id}`);

    const a = await verified(one1, 1, 'CHK-001', 30, 'COMMENCEMENT', 'COMPLETION', 'CERTIFICATION');
    await must('user', 'PATCH', `/batch-milestones/${a.milestones[0]!.id}/invoice-quantity`, { quantity: 28, reason: 'Two students did not join' });
    const i1 = (await generate(a.milestones[0]!.id)).data;
    check('Annexure 1, M1: 28 × 20,000 × 50% + 18% GST', money(i1, 'taxable_amount', 'gst_amount', 'total_amount'), ['280000.00', '50400.00', '330400.00']);
    const b = await verified(two, 2, 'CHK-002', 25, 'MID_COURSE');
    const i2 = (await generate(b.milestones[0]!.id)).data;
    check('Annexure 2, M1: 25 × 16,000 × 40%, GST taken out of the rate', money(i2, 'taxable_amount', 'gst_amount', 'total_amount'), ['135593.22', '24406.78', '160000.00']);
    await pay(i1.id, '150000.00');
    const typo = (await pay(i1.id, '108400.00')).data;
    await must('admin', 'POST', `/payments/${typo.id}/correct`, { amount: '180400.00', payment_date: T, payment_mode: 'RTGS', reason: 'Amount typed wrongly' });
    check('partial payment, a corrected one, fully paid', money(await invoiceOf(i1.id), 'received', 'outstanding', 'payment_status'), ['330400.00', '0.00', 'PAID']);
    check('a paisa too much is refused', (await pay(i2.id, '160000.01')).status, 422);
    await must('super', 'POST', `/invoices/${i2.id}/cancel`, { reason: 'Quantity was not final' });
    const i2b = (await generate(b.milestones[0]!.id)).data;
    check('a cancelled invoice is replaced under the next number', [i2.invoice_number, i2b.invoice_number].map((n) => Number(String(n).slice(-4))), [2, 3]);
    const pdf = await raw('user', 'GET', `/invoices/${i1.id}/download`);
    check('the invoice PDF downloads', [pdf.status, Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()], [200, '%PDF-']);

    console.log('\n2. History is protected by the database itself');
    for (const [what, sql] of [
      ['an issued invoice', `UPDATE invoices SET total_amount = 1 WHERE id = '${i1.id}'`],
      ['a payment', `DELETE FROM invoice_payments WHERE invoice_id = '${i1.id}'`],
      ['the audit log', 'DELETE FROM audit_logs'],
    ] as const) {
      const refused = await db.transaction(async (tx) => { await tx.query(sql); }).then(() => false, () => true);
      check(`${what} cannot be changed or deleted, not even with SQL`, refused, true);
    }

    console.log('\n3. Requests at the same moment');
    const many = await together(8, (i) => verified(one1, 1, `CHK-1${String(i).padStart(2, '0')}`, 20, 'COMMENCEMENT', 'COMPLETION', 'CERTIFICATION'));
    const same = await together(20, () => generate(many[0]!.milestones[0]!.id));
    check('20 times "Generate" on one milestone: one invoice', tally(same), { 201: 1, 409: 19 });
    const others = await Promise.all(many.slice(1).flatMap((m) => [generate(m.milestones[0]!.id), generate(m.milestones[1]!.id)]));
    check('14 different milestones: 14 invoices', tally(others), { 201: 14 });
    const numbers = (await rows<{ n: string }>('SELECT invoice_number AS n FROM invoices')).map((r) => Number(r.n.slice(-4))).sort((x, y) => x - y);
    check('every number once, none left out', numbers, numbers.map((_x, i) => i + 1));
    const target = same.find((r) => r.status === 201)!.data;
    const part = dec(target.total_amount as string).times('0.4').toFixed(2);
    const paid = await together(10, () => pay(target.id, part));
    check('10 payments of 40% each: two fit, eight are refused', tally(paid), { 201: 2, 422: 8 });
    check('the outstanding amount is the remaining 20%', (await invoiceOf(target.id)).outstanding, dec(target.total_amount as string).minus(dec(part).times(2)).toFixed(2));
    const reversals = await together(5, () => ask('admin', 'POST', `/payments/${paid.find((p) => p.status === 201)!.data.id}/reverse`, { reason: 'Cheque returned' }));
    check('5 reversals of one payment: one counts', reversals.filter((r) => r.status < 300).length, 1);

    let clean = 0;
    for (const r of others.slice(0, 6)) {
      const [p, c] = await Promise.all([pay(r.data.id, '1000.00'), ask('super', 'POST', `/invoices/${r.data.id}/cancel`, { reason: 'At the same moment as a payment' })]);
      const now = await invoiceOf(r.data.id);
      if (p.status < 300 !== c.status < 300 && (now.status === 'CANCELLED') === c.status < 300 && now.received === (p.status < 300 ? '1000.00' : '0.00')) clean += 1;
    }
    check('a payment and a cancellation of one invoice, 6 times: always exactly one', clean, 6);

    let fits = 0;
    const c3 = await together(6, (i) => verified(one1, 1, `CHK-2${String(i).padStart(2, '0')}`, 30, 'COMMENCEMENT'));
    for (const x of c3) {
      const m = x.milestones[0]!.id;
      const [g, q] = await Promise.all([generate(m), ask('user', 'PATCH', `/batch-milestones/${m}/invoice-quantity`, { quantity: 27, reason: 'At the same moment as the invoice' })]);
      const d = await must<{ quantities: { invoice: number }; amounts: { total: string } }>('user', 'GET', `/batch-milestones/${m}/details`);
      if (g.status === 201 && d.quantities.invoice === (q.status < 300 ? 27 : 30) && g.data.total_amount === dec('11800').times(d.quantities.invoice).toFixed(2)) fits += 1;
    }
    check('an invoice and a quantity change, 6 times: the invoice always has the quantity shown', fits, 6);
    check('8 POs for one batch: one is issued', (await together(8, () => ask('user', 'POST', `/batches/${a.id}/purchase-orders`))).filter((r) => r.status === 201).length, 1);
    check('6 times the same new batch: one is saved', (await together(6, () => ask('admin', 'POST', '/batches', batchBody(one1, 1, 'CHK-300', 10)))).filter((r) => r.status === 201).length, 1);
    const draft = (await must('admin', 'POST', '/batches', batchBody(one1, 1, 'CHK-301', 10))).id;
    await together(6, () => ask('admin', 'POST', `/batches/${draft}/approve`));
    check('6 approvals of one batch: its 3 milestones are made once', (await must<Json[]>('user', 'GET', `/batches/${draft}/milestones`)).length, 3);
    const fees = await together(4, () => must('super', 'POST', '/financial-configs', { course_id: two, annexure_type_id: annexure(2), fee_per_student: '17000.00', fee_includes_gst: true, gst_rate: '18', effective_from: day(30) }));
    await Promise.all(fees.map((f) => ask('super', 'POST', `/financial-configs/${f.id}/activate`, { supersede: true })));
    check('4 fees for the same dates: one is in force', (await one<{ n: number }>(`SELECT count(*)::int AS n FROM course_financial_configs WHERE course_id = $1 AND status = 'ACTIVE' AND effective_from = $2`, [two, day(30)]))!.n, 1);
    const job = jobOf('milestone-refresh')!;
    await Promise.all([...Array.from({ length: 3 }, () => runJob(job)), ...c3.map((x) => ask('user', 'GET', `/batches/${x.id}/milestones`)), ...c3.map((x) => ask('admin', 'POST', `/batch-milestones/${x.milestones[2]!.id}/not-eligible`, { reason: 'While the job runs' }))]);
    check('the status job while people work: nobody is blocked', unexpected, []);

    console.log('\n4. The sums agree');
    const sums = (await one<Record<string, string>>(`SELECT
      (SELECT coalesce(sum(total_amount), 0)::text FROM invoices WHERE status = 'ISSUED') AS invoiced,
      (SELECT count(*)::text FROM invoices WHERE total_amount <> taxable_amount + gst_amount) AS wrong_totals,
      (SELECT count(*)::text FROM (SELECT milestone_id FROM invoices WHERE status = 'ISSUED' GROUP BY 1 HAVING count(*) > 1) x) AS twice`))!;
    const summary = await must<Record<string, unknown>>('super', 'GET', '/dashboard/summary');
    check('the dashboard shows what the invoices add up to', JSON.stringify(summary).includes(`"${sums.invoiced}"`), true);
    check('taxable + GST = total on every invoice; no milestone invoiced twice', [sums.wrong_totals, sums.twice], ['0', '0']);

    if (!rehearse) {
      await db.close();
      db = await connect();
      const again = await invoiceOf(i1.id);
      const file = await raw('user', 'GET', `/invoices/${i1.id}/download`);
      check('after connecting again: the same amounts and the stored PDF', [...money(again, 'total_amount', 'received', 'outstanding'), file.status], ['330400.00', '330400.00', '0.00', 200]);
      const after = await counted();
      console.log('\nRows added:');
      for (const [name, n] of after) if (n !== (before.get(name) ?? 0)) console.log(`  ${name.padEnd(32)} ${n - (before.get(name) ?? 0)}`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await db.close();
  }
  if (unexpected.length) console.log('\nServer errors:', unexpected);
  console.log(failed.length || unexpected.length ? `\n${failed.length} WRONG, ${unexpected.length} server errors` : '\nEverything as it should be.');
  process.exitCode = failed.length || unexpected.length ? 1 : 0;
}

const work = command === 'look' ? look : command === 'run' || rehearse ? run : null;
if (!work) {
  console.log('Usage: npm run pg:look | pg:check | pg:rehearse');
  process.exitCode = 1;
} else
  work().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
