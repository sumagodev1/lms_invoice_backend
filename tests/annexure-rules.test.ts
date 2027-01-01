import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workflowOf } from '../src/domain/invoicing';
import { ANNEXURE_2_RULES } from '../src/domain/invoicing/annexure2';
import { descriptionProblem, renderDescription, type AnnexureRules } from '../src/domain/invoicing/rules';
import { setToday } from '../src/lib/dates';
import { annexureId, approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, milestonesOf, type TestContext } from './helpers/app';

/*
 * What a user configures of an Annexure besides its milestones: the milestone types, the order rules
 * and the wording on the invoice. A batch that has started keeps the rules of its snapshot; an issued invoice keeps its text.
 */
let t: TestContext;
let a1: string;
let a2: string;
beforeAll(async () => {
  t = await createTestContext();
  a1 = await annexureId(t.db, 'ANNEXURE_1');
  a2 = await annexureId(t.db, 'ANNEXURE_2');
});
afterAll(() => setToday('2026-12-18'));

type Annexure = { id: string; name: string; workflow: string; rules: AnnexureRules; invoice_description: string };
const annexure = async (id: string) => ((await t.as('super').get('/annexure-types')).body.data as Annexure[]).find((a) => a.id === id)!;
const save = (id: string, body: object, who: 'super' | 'user' | 'management' = 'super') => t.as(who).patch(`/annexure-types/${id}`, body);
const milestone = (sequence: number, eligibility_type: string, percentage: string, over: object = {}) => ({
  sequence, code: `M${sequence}`, name: `Milestone ${sequence}`, percentage, eligibility_type, eligibility_condition: 'As agreed', date_method: 'START_DATE', ...over,
});

describe('the wording on the invoice', () => {
  const values = {
    PROGRAM: 'P', COURSE: 'Web – Basics', CENTRE: null, BATCH: 'B1', ANNEXURE: 'Annexure 1', MILESTONE_NO: '1', MILESTONE_CODE: 'M1', MILESTONE: 'Start',
    MILESTONE_DESCRIPTION: null, PERCENTAGE: '50', DURATION: '3 months', INSTALMENT: '1st', CONDITION: 'commencement',
  };
  it('fills the placeholders and leaves out a part without a value', () => {
    const usual = '{PROGRAM} – {COURSE} – Batch {BATCH} – {ANNEXURE} – Milestone {MILESTONE_NO} ({MILESTONE}) – Duration {DURATION}';
    expect(renderDescription(usual, values)).toBe('P – Web – Basics – Batch B1 – Annexure 1 – Milestone 1 (Start) – Duration 3 months');
    expect(renderDescription(usual, { ...values, DURATION: null })).toBe('P – Web – Basics – Batch B1 – Annexure 1 – Milestone 1 (Start)');
    expect(renderDescription('{MILESTONE_DESCRIPTION} - {COURSE}, {PERCENTAGE}%', values)).toBe('Web – Basics, 50%');
    expect(renderDescription('{COURSE} - Centre {CENTRE}', values)).toBe('Web – Basics');
    expect(renderDescription('{COURSE} - Centre {CENTRE}', { ...values, CENTRE: 'Pune' })).toBe('Web – Basics - Centre Pune');
  });
  it('refuses an unknown or broken placeholder, and a text that says the same on every invoice', () => {
    expect(descriptionProblem('{COURSE} – {RATE}')).toMatch(/\{RATE\} is not known/);
    expect(descriptionProblem('{course}')).toMatch(/capital letters/);
    expect(descriptionProblem('{COURSE')).toMatch(/capital letters/);
    expect(descriptionProblem('Training services')).toMatch(/at least one placeholder/);
    expect(descriptionProblem('Centre {CENTRE}')).toMatch(/always has a value/);
    expect(descriptionProblem('Training: {COURSE}, {CENTRE}')).toBeNull();
  });
});

describe('the rules of an Annexure type', () => {
  it('start as the PRD describes them', async () => {
    expect((await annexure(a1)).rules).toEqual(workflowOf({ workflow: 'ANNEXURE_1' }).rules);
    expect((await annexure(a2)).rules).toEqual(workflowOf({ workflow: 'ANNEXURE_2' }).rules);
    expect(() => workflowOf({ workflow: 'ANNEXURE_9' })).toThrow(/Unknown/);
  });

  it('are changed only with the permission', async () => {
    expect((await save(a2, { rules: ANNEXURE_2_RULES }, 'user')).status).toBe(403);
    expect((await save(a2, { invoice_description: 'Training {COURSE}' }, 'management')).status).toBe(403);
  });

  it('are refused when they contradict themselves', async () => {
    const { milestone_types } = ANNEXURE_2_RULES;
    const bad = async (rules: object) => {
      const r = await save(a2, { rules });
      expect(r.status).toBe(422);
      return JSON.stringify(r.body);
    };
    expect(await bad({ ...ANNEXURE_2_RULES, milestone_types: {} })).toMatch(/at least one milestone type/);
    expect(await bad({ ...ANNEXURE_2_RULES, milestone_types: { ...milestone_types, PLACEMENT: ['ATTENDANCE'] } })).toMatch(/always needs the placement verification/);
    expect(await bad({ ...ANNEXURE_2_RULES, first_milestone: 'COMMENCEMENT' })).toMatch(/type this Annexure uses/);
    await bad({ ...ANNEXURE_2_RULES, milestone_types: { ...milestone_types, SOMETHING: [] } });
    expect((await save(a2, { invoice_description: '{COURSE} {RATE}' })).status).toBe(422);
  });

  it('are refused when an active milestone configuration does not fit them, and nothing is saved', async () => {
    const before = await annexure(a2);
    const { ASSESSMENT: _out, ...milestone_types } = ANNEXURE_2_RULES.milestone_types;
    const r = await save(a2, { name: 'Not saved', rules: { ...ANNEXURE_2_RULES, milestone_types } });
    expect(r.status).toBe(422);
    expect(JSON.stringify(r.body)).toMatch(/Annexure 2 default.* version 1: M3: the condition type \\"assessment\\" is not used by/);
    expect(await annexure(a2)).toEqual(before);
  });
});

describe('a change of the rules', () => {
  /* The milestone types in the terms a batch has. */
  const rulesOf = async (batchId: string) =>
    Object.keys((await t.as('super').get(`/batches/${batchId}`)).body.data.snapshot.terms.annexure.rules.milestone_types as object).sort();
  let running: string;
  let ids: { programId: string; courseId: string };

  it('reaches new batches; a batch that has started keeps its own until its terms are revised', async () => {
    ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2');
    running = await makeBatch(t, ids, 'ANNEXURE_2');
    await t.as('super').post(`/batches/${running}/approve`);
    expect(await rulesOf(running)).toEqual(['ASSESSMENT', 'COMPLETION', 'CUSTOM', 'MID_COURSE', 'PLACEMENT']);

    /* A kind that is not verified any more (OPEN_QUESTIONS Q-68), as a page opened before sends it, is dropped. */
    const r = await save(a2, { rules: { ...ANNEXURE_2_RULES, milestone_types: { ...ANNEXURE_2_RULES.milestone_types, COMMENCEMENT: ['COMMENCEMENT'] } } });
    expect(r.status).toBe(200);
    expect(r.body.data.rules.milestone_types).toMatchObject({ COMMENCEMENT: [], PLACEMENT: ['PLACEMENT'] });
    const audited = await t.as('super').get(`/audit-logs?entity=annexure_type&record_id=${a2}`);
    expect(audited.body.data[0]).toMatchObject({ action: 'annexure.update' });

    expect(await rulesOf(running)).not.toContain('COMMENCEMENT');
    const fresh = await makeBatch(t, ids, 'ANNEXURE_2');
    await t.as('super').post(`/batches/${fresh}/approve`);
    expect(await rulesOf(fresh)).toContain('COMMENCEMENT');

    const revised = await t.as('super').post(`/batches/${running}/revise-terms`, { reason: 'The client asked for a first payment', newest_terms: true });
    expect(revised.status).toBe(200);
    expect(await rulesOf(running)).toContain('COMMENCEMENT');
  });

  it('lets Annexure 2 be set up in another way, without touching Annexure 1', async () => {
    const before = await annexure(a1);
    const draft = await t.as('super').post('/milestone-configs', {
      annexure_type_id: a2, name: 'Start, then completion', effective_from: '2027-04-01',
      items: [milestone(1, 'COMMENCEMENT', '60'), milestone(2, 'COMPLETION', '40', { date_method: 'END_DATE' })],
    });
    expect(draft.body.data.problems).toEqual([]);
    expect((await t.as('super').post(`/milestone-configs/${draft.body.data.id}/activate`, { supersede: true })).status).toBe(200);
    const batch = await makeBatch(t, ids, 'ANNEXURE_2', { start_date: '2027-04-01', end_date: '2027-06-30' });
    await t.as('super').post(`/batches/${batch}/approve`);
    expect((await milestonesOf(t, batch)).map((m) => `${m.code} ${Number(m.percentage)}`)).toEqual(['M1 60', 'M2 40']);

    /* Annexure 1 has rules of its own: a mid-course milestone is still not one of its. */
    expect(await annexure(a1)).toEqual(before);
    const other = await t.as('super').post('/milestone-configs', {
      annexure_type_id: a1, name: 'Mid-course first', effective_from: '2028-01-01', items: [milestone(1, 'MID_COURSE', '100', { date_method: 'PERCENT_OF_DURATION', date_value: '50' })],
    });
    expect(other.body.data.problems.join()).toMatch(/"mid-course" is not used by Annexure 1/);
    expect(other.body.data.problems.join()).toMatch(/starts with the training commencement milestone/);
  });

  it('lets the order rules be switched off', async () => {
    const body = { annexure_type_id: a1, name: 'Placement first', effective_from: '2029-01-01', items: [milestone(1, 'PLACEMENT', '10', { placement_threshold: '75' }), milestone(2, 'COMMENCEMENT', '90')] };
    const draft = await t.as('super').post('/milestone-configs', body);
    expect(draft.body.data.problems).toHaveLength(2);
    const { rules } = await annexure(a1);
    expect((await save(a1, { rules: { ...rules, first_milestone: null, placement_last: false } })).status).toBe(200);
    expect((await t.as('super').get(`/milestone-configs/${draft.body.data.id}`)).body.data.problems).toEqual([]);
  });
});

describe('deleting an Annexure', () => {
  const add = async (name: string, copy_from?: string) => {
    const r = await t.as('super').post('/annexure-types', { name, copy_from });
    expect(r.status).toBe(201);
    return r.body.data.id as string;
  };
  const remove = (id: string, who: 'super' | 'admin' = 'super') => t.as(who).delete(`/annexure-types/${id}`);
  const problem = async (id: string) => (await annexure(id) as Annexure & { delete_problem: string | null }).delete_problem;

  it('removes an unused one with its payment terms, and keeps what it was in the audit log', async () => {
    const id = await add('Annexure Unused', a1);
    expect(await problem(id)).toBeNull();
    expect((await remove(id, 'admin')).status).toBe(403);
    expect((await remove(id)).status).toBe(200);
    expect(await annexure(id)).toBeUndefined();
    expect((await t.db.query('SELECT 1 FROM milestone_config_sets WHERE annexure_type_id = $1', [id])).rows).toHaveLength(0);
    const log = (await t.db.query<{ before: { name: string; payment_terms: { items: unknown[] }[] } }>("SELECT before FROM audit_logs WHERE action = 'annexure.delete' AND record_id = $1", [id])).rows;
    expect(log).toHaveLength(1);
    expect(log[0]!.before.name).toBe('Annexure Unused');
    expect(log[0]!.before.payment_terms[0]!.items).toHaveLength(3);
    expect((await remove(id)).status).toBe(404);
  });

  it('refuses Annexure 1 and 2', async () => {
    for (const id of [a1, a2]) {
      const r = await remove(id);
      expect(r.status).toBe(409);
      expect(r.body.message).toMatch(/built on.*Switch it off instead/);
    }
  });

  it('refuses one with a course fee, a draft batch (also a deleted one) or a PO template', async () => {
    const ids = await makeCourse(t);
    const fee = await add('Annexure Fee');
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1', { annexure_type_id: fee });
    expect(await problem(fee)).toMatch(/Course fees/);

    const used = await add('Annexure Batch');
    const batch = await makeBatch(t, ids, 'ANNEXURE_1', { annexure_type_id: used });
    expect(await problem(used)).toMatch(/Batches use it/);
    expect((await t.as('super').delete(`/batches/${batch}`)).status).toBe(200);
    expect(await problem(used)).toMatch(/deleted draft batch/);

    const templated = await add('Annexure Template');
    await t.db.query("INSERT INTO po_templates (code, name, annexure_type_id, scope_key) VALUES ('DEL-1', 'Template', $1::uuid, $1::text || ':*')", [templated]);
    expect(await problem(templated)).toMatch(/PO template/);

    for (const id of [fee, used, templated]) {
      expect((await remove(id)).status).toBe(409);
      expect(await annexure(id)).toBeDefined();
    }
  });
});

describe('the wording and the invoices', () => {
  it('new invoices use the wording as it is now; an issued invoice keeps its text', async () => {
    await t.as('super').put('/company', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27' });
    await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27' });
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { name: 'WORDS-1' });
    setToday('2027-04-05');
    const [m1, m2] = await milestonesOf(t, batchId);
    const issue = async (id: string) => {
      const r = await t.as('user').post(`/batch-milestones/${id}/invoices`);
      expect(r.status).toBe(201);
      return r.body.data.id as string;
    };
    const textOf = async (id: string) => (await t.as('user').get(`/invoices/${id}`)).body.data.content.line.description as string;
    const first = await issue(m1!.id);
    expect(await textOf(first)).toMatch(/ – Batch WORDS-1 – Annexure-I – Milestone 1 \(Training Commencement\) – Duration Three Months$/);

    expect((await save(a1, { invoice_description: 'Training services, {PERCENTAGE}% on {MILESTONE} – {BATCH} – {MILESTONE_DESCRIPTION}' })).status).toBe(200);
    const second = await issue(m2!.id);
    expect(await textOf(second)).toBe('Training services, 40% on Course Completion & Certification – WORDS-1 – Payment on completion of the training programme and certification.');
    expect(await textOf(first)).toMatch(/^Program .*Milestone 1/);
    expect((await annexure(a2)).invoice_description).toMatch(/^\{PROGRAM\}/);
  });
});
