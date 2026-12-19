import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { workflowOf } from '../src/domain/invoicing';
import { ANNEXURE_2_RULES } from '../src/domain/invoicing/annexure2';
import { descriptionProblem, renderDescription, type AnnexureRules } from '../src/domain/invoicing/rules';
import { setToday } from '../src/lib/dates';
import { annexureId, approvedBatch, createTestContext, makeBatch, makeCourse, makeFinancialConfig, milestonesOf, needVerifications, type TestContext } from './helpers/app';

/*
 * What a user configures of an Annexure besides its milestones: the milestone types with their verifications, the order rules
 * and the wording on the invoice. A batch that has started keeps the rules of its snapshot; an issued invoice keeps its text.
 */
let t: TestContext;
let a1: string;
let a2: string;
beforeAll(async () => {
  t = await createTestContext();
  await needVerifications(t);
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
const neededOf = async (batchId: string) =>
  ((await t.as('super').get(`/batches/${batchId}`)).body.data.milestones as { code: string; needed_verifications: string[] }[]).map((m) => `${m.code}: ${m.needed_verifications.join('+')}`);

describe('the wording on the invoice', () => {
  const values = {
    PROGRAM: 'P', COURSE: 'Web – Basics', CENTRE: null, BATCH: 'B1', ANNEXURE: 'Annexure 1', MILESTONE_NO: '1', MILESTONE_CODE: 'M1', MILESTONE: 'Start',
    MILESTONE_DESCRIPTION: null, PERCENTAGE: '50', DURATION: '3 months',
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
  let running: string;
  let ids: { programId: string; courseId: string };

  it('reaches new batches; a batch that has started keeps its own until its terms are revised', async () => {
    ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2');
    running = await makeBatch(t, ids, 'ANNEXURE_2');
    await t.as('super').post(`/batches/${running}/approve`);
    const usual = ['M1: MID_COURSE', 'M2: COMPLETION', 'M3: ASSESSMENT', 'M4: PLACEMENT'];
    expect(await neededOf(running)).toEqual(usual);

    const r = await save(a2, {
      rules: { ...ANNEXURE_2_RULES, milestone_types: { ...ANNEXURE_2_RULES.milestone_types, COMMENCEMENT: ['COMMENCEMENT'], ASSESSMENT: ['ATTENDANCE', 'ASSESSMENT'] } },
    });
    expect(r.status).toBe(200);
    expect(r.body.data.rules.milestone_types.ASSESSMENT).toEqual(['ASSESSMENT', 'ATTENDANCE']);
    const audited = await t.as('super').get(`/audit-logs?entity=annexure_type&record_id=${a2}`);
    expect(audited.body.data[0]).toMatchObject({ action: 'annexure.update' });

    setToday('2027-07-01');
    const assessment = async (batchId: string) => (await milestonesOf(t, batchId))[2]!.blockers.join();
    expect(await neededOf(running)).toEqual(usual);
    await t.as('super').patch(`/batches/${running}`, { approved_quantity: 29 });
    expect(await assessment(running)).not.toMatch(/Attendance/);

    const fresh = await makeBatch(t, ids, 'ANNEXURE_2');
    await t.as('super').post(`/batches/${fresh}/approve`);
    expect(await neededOf(fresh)).toEqual(['M1: MID_COURSE', 'M2: COMPLETION', 'M3: ASSESSMENT+ATTENDANCE', 'M4: PLACEMENT']);
    expect(await assessment(fresh)).toMatch(/Attendance verification has not been submitted/);

    const revised = await t.as('super').post(`/batches/${running}/revise-terms`, { reason: 'The client asked for attendance' });
    expect(revised.status).toBe(200);
    expect(await neededOf(running)).toContain('M3: ASSESSMENT+ATTENDANCE');
    setToday('2026-12-18');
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
    expect(await neededOf(batch)).toEqual(['M1: COMMENCEMENT', 'M2: COMPLETION']);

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

describe('the wording and the invoices', () => {
  it('new invoices use the wording as it is now; an issued invoice keeps its text', async () => {
    await t.as('super').post('/company-profiles', { name: 'Test Vendor Pvt Ltd', address: '1 Test Road, Pune 411001', state: 'Maharashtra', state_code: '27' });
    await t.as('super').post('/clients', { name: 'Test Client', billing_address: '2 Test Street, Mumbai 400001', state: 'Maharashtra', state_code: '27' });
    const { batchId } = await approvedBatch(t, 'ANNEXURE_1', { name: 'WORDS-1' });
    setToday('2027-04-05');
    const verified = async (kind: string, event_date: string) => {
      const v = await t.as('user').post(`/batches/${batchId}/verifications`, { kind, event_date });
      expect((await t.as('admin').post(`/verifications/${v.body.data.id}/approve`, {})).status).toBe(200);
    };
    await verified('COMMENCEMENT', '2027-01-02');
    await verified('COMPLETION', '2027-03-31');
    await verified('CERTIFICATION', '2027-04-02');
    const [m1, m2] = await milestonesOf(t, batchId);
    const issue = async (id: string) => {
      const r = await t.as('user').post(`/batch-milestones/${id}/invoices`);
      expect(r.status).toBe(201);
      return r.body.data.id as string;
    };
    const textOf = async (id: string) => (await t.as('user').get(`/invoices/${id}`)).body.data.content.line.description as string;
    const first = await issue(m1!.id);
    expect(await textOf(first)).toMatch(/ – Batch WORDS-1 – Annexure 1 – Milestone 1 \(Training Commencement\) – Duration 3 months$/);

    expect((await save(a1, { invoice_description: 'Training services, {PERCENTAGE}% on {MILESTONE} – {BATCH} – {MILESTONE_DESCRIPTION}' })).status).toBe(200);
    const second = await issue(m2!.id);
    expect(await textOf(second)).toBe('Training services, 40% on Course Completion & Certification – WORDS-1 – Payment on completion of the training programme and certification.');
    expect(await textOf(first)).toMatch(/^Program .*Milestone 1/);
    expect((await annexure(a2)).invoice_description).toMatch(/^\{PROGRAM\}/);
  });
});
