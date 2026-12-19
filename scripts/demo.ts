/*
 * npm run demo: the API with made-up data, to try the panel without a database server. The database is PGlite in memory and
 * the documents go to a temporary folder; both are gone when the process stops. Whatever .env says about a database is
 * overridden here, so this command can never reach a real one, and it listens on this computer only.
 *
 * Every name, rate and number below is invented. Dates are counted back from today.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'sarthi-invoicing-demo-'));
Object.assign(process.env, {
  NODE_ENV: 'development',
  LOG_LEVEL: 'warn',
  DB_DRIVER: 'pglite',
  PGLITE_DIR: '',
  STORAGE_DIR: storage,
  SESSION_SECRET: 'demo-only-session-secret-0123456789-abcdefghijklmnopqrstuvwxyz',
  SECRETS_KEY: 'dGVzdC1vbmx5LXNlY3JldHMta2V5LTMyLWJ5dGVzISE=',
  BCRYPT_ROUNDS: '4',
  JOBS_ENABLED: 'false',
  JOBS_TICK_SECONDS: '10',
  SMTP_HOST: '',
  RATE_LIMIT_MAX: '100000',
  AUTH_RATE_LIMIT_MAX: '1000',
});

/* The sign-ins of the demo, one per default role. They exist in the demo's own memory only. */
const DEMO_PASSWORD = 'demo-Passw0rd';
const USERS = {
  super: ['Asha Super Admin', 'super@demo.local', 'Super Admin'],
  admin: ['Ravi Invoicing Admin', 'admin@demo.local', 'Invoicing Admin'],
  user: ['Meera Invoicing User', 'user@demo.local', 'Invoicing User'],
  payment: ['Kiran Payments', 'payments@demo.local', 'Payment Management User'],
  management: ['Nisha Management', 'management@demo.local', 'Higher Authority / Management'],
} as const;
type Who = keyof typeof USERS;
type Json = Record<string, unknown> & { id: string };

async function main() {
  const { createApp } = await import('../src/app');
  const { env } = await import('../src/config/env');
  const { pgliteDatabase, useDatabase, one } = await import('../src/db/database');
  const { migrate } = await import('../src/db/migrate');
  const { addDays, setToday, today } = await import('../src/lib/dates');
  const { hashPassword } = await import('../src/lib/secrets');
  const { issueSession } = await import('../src/lib/tokens');
  const { runJob, JOBS } = await import('../src/jobs/jobs');
  const { startScheduler } = await import('../src/jobs/scheduler');
  const { replaceMailer } = await import('../src/lib/mailer');
  /* No mail leaves the demo. */
  replaceMailer(async (m) => console.log(`[demo] not really sent: "${m.subject}" to ${m.to.join(', ')}`));

  const db = await pgliteDatabase();
  useDatabase(db);
  await migrate(db);
  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(env.PORT, '127.0.0.1', resolve));

  const hash = await hashPassword(DEMO_PASSWORD);
  const tokens = {} as Record<Who, string>;
  for (const [key, [name, email, role]] of Object.entries(USERS) as [Who, readonly [string, string, string]][]) {
    const u = (await one<{ id: string; password_changed_at: Date }>(
      'INSERT INTO users (name, email, password_hash, role_id) SELECT $1, $2, $3, id FROM roles WHERE name = $4 RETURNING id, password_changed_at',
      [name, email, hash, role],
    ))!;
    tokens[key] = issueSession(u.id, u.password_changed_at).token;
  }

  /* The demo data goes in through the API itself, by the roles that do each step, so it is data the panel could have made. */
  const call = async <T = Json>(who: Who, method: string, url: string, body?: unknown): Promise<T> => {
    const form = body instanceof FormData;
    const r = await fetch(`http://127.0.0.1:${env.PORT}/api/v1${url}`, {
      method,
      headers: { Authorization: `Bearer ${tokens[who]}`, ...(body && !form ? { 'Content-Type': 'application/json' } : {}) },
      body: form ? body : body ? JSON.stringify(body) : undefined,
    });
    const json = (await r.json()) as { data: T };
    if (!r.ok) throw new Error(`${method} ${url}: ${JSON.stringify(json)}`);
    return json.data;
  };
  const T = today();
  const day = (offset: number) => addDays(T, offset);
  const on = (offset: number) => setToday(day(offset));
  const refresh = async () => {
    for (const j of JOBS.filter((x) => /milestone|refresh/i.test(x.key))) await runJob(j);
  };

  const annexures = await call<(Json & { code: string })[]>('super', 'GET', '/annexure-types');
  const annexure = (n: 1 | 2) => annexures.find((a) => a.code === `ANNEXURE_${n}`)!.id;

  await call('super', 'POST', '/company-profiles', {
    name: 'Demo Training Services Pvt Ltd', address: '1 Example Road, Pune 411001', state: 'Maharashtra', state_code: '27',
    gstin: '27AAAAA0000A1Z5', pan: 'AAAAA0000A', bank_name: 'Demo Bank', bank_account_name: 'Demo Training Services Pvt Ltd', bank_account_number: '000000000000', bank_ifsc: 'DEMO0000001', bank_branch: 'Example Road, Pune',
    email: 'accounts@example.com', phone: '000-0000000', signatory_name: 'A. Signatory', signatory_designation: 'Director',
  });
  await call('super', 'POST', '/clients', { name: 'Demo Client Department', billing_address: '2 Sample Street, Mumbai 400001', state: 'Maharashtra', state_code: '27', gstin: '27BBBBB1111B1Z5', buyer_name: 'Finance Officer', vendor_code: 'V-1001' });
  await call('super', 'POST', '/clients', { name: 'Demo Client (Gujarat)', billing_address: '3 Sample Street, Ahmedabad 380001', state: 'Gujarat', state_code: '24' });

  const programs: Record<string, string> = {};
  for (const name of ['Digital Skills Program', 'Industry Readiness Program']) programs[name] = (await call('super', 'POST', '/programs', { name, code: name.split(' ').map((w) => w[0]).join('') })).id;
  const courses: Record<string, { program: string; id: string }> = {};
  const course = async (program: string, name: string, code: string, fee: string, gst: string, annex: 1 | 2) => {
    const c = await call('super', 'POST', '/courses', { program_id: programs[program], name, code, duration_value: 1, duration_unit: 'MONTHS' });
    courses[code] = { program: programs[program]!, id: c.id };
    const f = await call('super', 'POST', '/financial-configs', { course_id: c.id, annexure_type_id: annexure(annex), fee_per_student: fee, fee_includes_gst: annex === 2, gst_rate: gst, effective_from: '2026-11-13' });
    await call('super', 'POST', `/financial-configs/${f.id}/activate`, {});
  };
  await course('Digital Skills Program', 'Full Stack Web Development', 'FSD', '20000.00', '18', 1);
  await course('Digital Skills Program', 'Python Programming', 'PY', '16000.00', '18', 2);
  await course('Digital Skills Program', 'Data Analytics', 'DA', '22000.00', '18', 1);
  await course('Industry Readiness Program', 'Cloud Computing', 'CC', '25000.00', '18', 2);
  await course('Industry Readiness Program', 'Digital Marketing', 'DM', '12000.00', '12', 1);

  const template = await call<Json & { versions: Json[] }>('super', 'POST', '/po-templates', {
    code: 'STANDARD', name: 'Standard purchase order', description: 'Used for every Annexure and program.',
    content: {
      company_name: 'Demo Training Services Pvt Ltd', company_address: '1 Example Road, Pune 411001', number_format: 'SARTHI/PO/{FY}/{SEQ:4}',
      recipient_name: 'Demo Training Partner', recipient_address: '9 Partner Lane, Nashik', intro_text: 'Please conduct the training of the batch below on these terms.',
      show_financial_details: true, show_gst: true, show_milestone_schedule: true,
      terms_and_conditions: '1. Payment follows the milestone schedule.\n2. Attendance is recorded every day.', signatory_name: 'A. Signatory', signatory_designation: 'Director',
    },
  });
  await call('super', 'POST', `/po-template-versions/${template.versions[0]!.id}/activate`, {});

  /* Pune is also a centre of IPP below, with the same code: it becomes that one. */
  const pune = (await call('super', 'POST', '/centres', { name: 'Pune Centre', code: 'PUNE', district_name: 'Pune' })).id;
  const nagpur = (await call('super', 'POST', '/centres', { name: 'Nagpur Centre', code: 'NAGPUR', district_name: 'Nagpur' })).id;

  const batch = async (code: string, name: string, n: 1 | 2, quantity: number, start: number, end: number, over: object = {}) =>
    (await call('admin', 'POST', '/batches', { program_id: courses[code]!.program, course_id: courses[code]!.id, name, batch_quantity: quantity, approved_quantity: quantity, start_date: day(start), end_date: day(end), annexure_type_id: annexure(n), ...over })).id;
  const approve = (id: string) => call('admin', 'POST', `/batches/${id}/approve`);
  const po = (id: string) => call('user', 'POST', `/batches/${id}/purchase-orders`);
  const milestone = async (id: string, code: string) => (await call<(Json & { code: string })[]>('user', 'GET', `/batches/${id}/milestones`)).find((m) => m.code === code)!.id;
  const submit = (id: string, kind: string, date: number, extra: object = {}) => call('user', 'POST', `/batches/${id}/verifications`, { kind, event_date: day(date), ...extra });
  const verify = async (id: string, kind: string, date: number, extra: object = {}) => call('admin', 'POST', `/verifications/${(await submit(id, kind, date, extra)).id}/approve`, {});
  const quantity = (m: string, q: number, reason: string) => call('user', 'PATCH', `/batch-milestones/${m}/invoice-quantity`, { quantity: q, reason });
  const invoice = (m: string) => call('user', 'POST', `/batch-milestones/${m}/invoices`);
  const pay = (inv: Json, amount: string, date: number, mode = 'NEFT', ref = '') =>
    call('payment', 'POST', `/invoices/${inv.id}/payments`, { amount, payment_date: day(date), payment_mode: mode, transaction_reference: ref || `DEMO${Math.abs(date)}${amount.slice(0, 4)}` });

  /* FSD-001: M1 paid in parts (one entry corrected), M2 partly paid, M3 waiting for placement. */
  on(-35);
  const fsd = await batch('FSD', 'FSD-001', 1, 30, -35, -5, { centre_id: pune });
  await approve(fsd);
  await po(fsd);
  await verify(fsd, 'COMMENCEMENT', -35);
  const fsd1 = await milestone(fsd, 'M1');
  await quantity(fsd1, 28, 'Two students did not join');
  on(-34);
  const i1 = await invoice(fsd1);
  on(-25);
  await pay(i1, '150000.00', -25);
  on(-15);
  const typo = await pay(i1, '108400.00', -15, 'RTGS');
  await call('admin', 'POST', `/payments/${typo.id}/correct`, { amount: '180400.00', payment_date: day(-15), payment_mode: 'RTGS', transaction_reference: typo.transaction_reference, reason: 'Amount typed wrongly' });
  on(-5);
  await verify(fsd, 'COMPLETION', -5);
  await verify(fsd, 'CERTIFICATION', -5);
  on(-4);
  const i2 = await invoice(await milestone(fsd, 'M2'));
  on(-2);
  await pay(i2, '100000.00', -2);

  /* PY-002: Annexure 2, M1 invoiced and pending, M2 coming up. */
  on(-35);
  const py = await batch('PY', 'PY-002', 2, 25, -35, 10, { centre_id: pune });
  await approve(py);
  await po(py);
  on(-12);
  await verify(py, 'MID_COURSE', -12);
  await invoice(await milestone(py, 'M1'));

  /* DA-003: M1 partly paid and overdue. */
  on(-35);
  const da = await batch('DA', 'DA-003', 1, 20, -35, 25, { centre_id: nagpur });
  await approve(da);
  await po(da);
  await verify(da, 'COMMENCEMENT', -35);
  const i3 = await invoice(await milestone(da, 'M1'));
  on(-20);
  await pay(i3, '50000.00', -20, 'CHEQUE', '004512');

  /* CC-004: running, nothing due yet. */
  on(-10);
  const cc = await batch('CC', 'CC-004', 2, 40, -10, 50, { approved_quantity: 38, centre_id: nagpur });
  await approve(cc);

  /* DM-005: ready to invoice. DM-006: its commencement waits for approval. */
  on(-3);
  const dm = await batch('DM', 'DM-005', 1, 24, -3, 28);
  await approve(dm);
  await verify(dm, 'COMMENCEMENT', -3);
  const dm6 = await batch('DM', 'DM-006', 1, 18, -2, 29);
  await approve(dm6);
  on(-1);
  await submit(dm6, 'COMMENCEMENT', -2, { remarks: 'Attendance sheet checked on day one' });

  /* FSD-007: a cancelled invoice and its replacement; M3 not payable. */
  on(-30);
  const fsd7 = await batch('FSD', 'FSD-007', 1, 15, -30, 5, { client_po_number: 'CPO-7781' });
  await approve(fsd7);
  await verify(fsd7, 'COMMENCEMENT', -30);
  const fsd71 = await milestone(fsd7, 'M1');
  const wrong = await invoice(fsd71);
  on(-28);
  await call('super', 'POST', `/invoices/${wrong.id}/cancel`, { reason: 'Quantity was not final' });
  await quantity(fsd71, 14, 'One student withdrew');
  await invoice(fsd71);
  await call('admin', 'POST', `/batch-milestones/${await milestone(fsd7, 'M3')}/not-eligible`, { reason: 'Placement is outside the scope of this batch' });

  /* A draft entered by hand, and batches from a pretend third-party API (one incomplete, one that later changes). */
  on(0);
  await batch('CC', 'CC-008', 2, 30, 14, 74, { approved_quantity: null });
  let records: object[] = [
    { id: 'EXT-101', name: 'PY-009', course: { code: 'PY' }, quantity: 30, start: day(7), end: day(40), annexure: 'ANNEXURE_2' },
    { id: 'EXT-102', name: 'DA-010', course: { code: 'DA' }, start: day(12), end: day(45), annexure: 'ANNEXURE_1' },
  ];
  const api = http.createServer((_q, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: { batches: records } }));
  });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  const config = await call('super', 'POST', '/api-configs', {
    name: 'Demo batch service', base_url: `http://127.0.0.1:${(api.address() as AddressInfo).port}`, endpoint: '/batches', records_path: 'data.batches',
    field_mapping: { external_id: 'id', name: 'name', course_code: 'course.code', batch_quantity: 'quantity', start_date: 'start', end_date: 'end', annexure_code: 'annexure' },
    sync_frequency_minutes: 60, is_enabled: true,
  });
  await call('super', 'POST', `/api-configs/${config.id}/sync`);
  const synced = (await call<(Json & { name: string })[]>('admin', 'GET', '/batches?search=PY-009'))[0]!;
  await call('admin', 'PATCH', `/batches/${synced.id}`, { batch_quantity: 32 });
  records = [{ ...records[0], quantity: 28 }, records[1]!];
  await call('super', 'POST', `/api-configs/${config.id}/sync`);

  /*
   * IPP, pretended: its batches that were started, as docs/IPP_REQUIREMENT_STARTED_BATCHES.md describes the answer. Annexure 3
   * is one a user adds: 50% on the first day, 40% on the 15th day, 10% on placement, with automatic invoices.
   */
  const third = await call<Json & { rules: { milestone_types: Record<string, string[]> } }>('super', 'POST', '/annexure-types', { name: 'Annexure 3', description: '50% on the first day, 40% on the 15th day, 10% on placement' });
  await call('super', 'PATCH', `/annexure-types/${third.id}`, { rules: { ...third.rules, milestone_types: { ...third.rules.milestone_types, COMMENCEMENT: [] } }, auto_invoice: true, invoice_mail_to: ['accounts@example.com'] });
  const item = (sequence: number, name: string, percentage: string, over: object) => ({ sequence, code: `M${sequence}`, name, percentage, ...over });
  const terms = await call('super', 'POST', '/milestone-configs', {
    annexure_type_id: third.id, name: 'Annexure 3: payment terms', effective_from: '2026-11-13',
    items: [
      item(1, 'First day', '50', { eligibility_type: 'COMMENCEMENT', eligibility_condition: 'On the first day of the course', date_method: 'START_DATE' }),
      item(2, 'Fifteenth day', '40', { eligibility_type: 'CUSTOM', eligibility_condition: 'On the 15th day of the course', date_method: 'DAYS_FROM_START', date_value: '14' }),
      item(3, 'Placement', '10', { eligibility_type: 'PLACEMENT', eligibility_condition: 'After placement', date_method: 'DAYS_FROM_END', date_value: '90', placement_threshold: '75' }),
    ],
  });
  await call('super', 'POST', `/milestone-configs/${terms.id}/activate`, {});
  const web = { id: 'd0000000-0000-4000-8000-000000000001', code: 'WEB_DEV', name: 'Web Development' };
  const java = { id: 'd0000000-0000-4000-8000-000000000002', code: 'JAVA', name: 'Java Programming' };
  const webNashik = { id: 'd0000000-0000-4000-8000-000000000003', code: 'WEB_DEV_2', name: 'Web Development' };
  const office = { id: 'd0000000-0000-4000-8000-000000000004', code: 'OFFICE', name: 'Office Automation' };
  const started = (n: number, c: typeof web, centre: string, start: number, size: number, students: number, end = start + 90) => ({
    id: `e0000000-0000-4000-8000-00000000000${n}`, code: `IPP-B-000${n}`, name: `IPP ${c.code} ${n}`, status: 'ONGOING', program: { code: 'IPP', name: '3 Month Internship Placement Program' }, course: c,
    centre: { id: `c-${centre}`, code: centre.toUpperCase(), name: `${centre} Centre` }, district: { id: `d-${centre}`, name: centre }, size, students,
    start_date: day(start), end_date: day(end), started_at: `${day(start)}T04:30:00.000Z`, ended_at: null, updated_at: `${day(start)}T04:30:00.000Z`,
  });
  /* Office Automation runs by Annexure 1 (40% on completion): both were planned to end yesterday, 4 is ended below, 5 by nobody yet. */
  const ipp: object[] = [started(1, web, 'Pune', -15, 30, 28), started(2, java, 'Pune', 0, 25, 25), started(4, office, 'Nashik', -30, 30, 26, -1), started(5, office, 'Pune', -30, 20, 20, -1)];
  const ippApi = http.createServer((_q, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ success: true, status: 200, message: 'Data retrieved successfully', data: ipp, meta: { total: ipp.length } }));
  });
  await new Promise<void>((resolve) => ippApi.listen(0, '127.0.0.1', resolve));
  const ippConfig = await call('super', 'POST', '/api-configs', {
    name: 'IPP', base_url: `http://127.0.0.1:${(ippApi.address() as AddressInfo).port}`, endpoint: '/api/v1/ipp/integrations/invoicing/batches', records_path: 'data', auth_type: 'BEARER',
    credentials: { token: 'demo-only-key-0123456789-0123456789' }, request_params: { started_from: day(-60) },
    field_mapping: {
      external_id: 'id', batch_code: 'code', name: 'name', program_code: 'program.code', program_name: 'program.name', course_external_id: 'course.id', course_code: 'course.code', course_name: 'course.name',
      centre_external_id: 'centre.id', centre_code: 'centre.code', centre_name: 'centre.name', district_name: 'district.name', batch_quantity: 'size', approved_quantity: 'students', start_date: 'start_date', end_date: 'end_date', started_at: 'started_at', ended_at: 'ended_at',
    },
    sync_frequency_minutes: 1, auto_start: true, is_enabled: true,
  });
  await call('super', 'POST', `/api-configs/${ippConfig.id}/sync`);
  /* Web Development is configured, so its batch goes on by itself; Java waits; the second Web Development has to be confirmed. */
  const all = await call<(Json & { name: string })[]>('super', 'GET', '/courses');
  for (const [there, annexure_type_id, fee_per_student] of [[web, third.id, '15000.00'], [office, annexure(1), '9000.00']] as const) {
    const fee = await call('super', 'POST', '/financial-configs', { course_id: all.find((c) => c.name === there.name)!.id, annexure_type_id, fee_per_student, fee_includes_gst: false, gst_rate: '18', effective_from: '2026-11-13' });
    await call('super', 'POST', `/financial-configs/${fee.id}/activate`, {});
  }
  ipp.push(started(3, webNashik, 'Nashik', -1, 30, 30));
  /* One student fewer there: taken over here, with a log row by the system. Batch 4 is ended, a day later than planned. */
  ipp[0] = { ...ipp[0], students: 27 };
  ipp[2] = { ...ipp[2], status: 'ENDED', end_date: day(0), ended_at: `${day(0)}T03:30:00.000Z` };
  await call('super', 'POST', `/api-configs/${ippConfig.id}/sync`);

  setToday(null);
  await refresh();
  const stopJobs = startScheduler();

  console.log(`
SARTHI Invoicing demo API: http://localhost:${env.PORT}/api/v1  (documentation: /api/v1/docs)
Database: in memory, made-up data only. Nothing is kept when this stops (Ctrl+C).

Start the panel with \`npm run dev\` in invoice_front, then sign in with any of:
${Object.values(USERS).map(([, email, role]) => `  ${email.padEnd(24)} ${role}`).join('\n')}
  Password of all of them: ${DEMO_PASSWORD}
`);

  const stop = () => {
    stopJobs();
    api.close();
    ippApi.close();
    server.close(() => void db.close().finally(() => process.exit(0)));
    server.closeAllConnections();
  };
  process.on('SIGINT', stop).on('SIGTERM', stop);
  process.on('exit', () => fs.rmSync(storage, { recursive: true, force: true }));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
