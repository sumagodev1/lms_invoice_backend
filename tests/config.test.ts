import { beforeAll, describe, expect, it } from 'vitest';
import { annexureId, createTestContext, makeCourse, makeFinancialConfig, type TestContext } from './helpers/app';

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});

const items = (percentages: number[]) =>
  percentages.map((p, i) => ({
    sequence: i + 1,
    code: `M${i + 1}`,
    name: `Milestone ${i + 1}`,
    percentage: String(p),
    eligibility_type: i === 0 ? 'COMMENCEMENT' : 'CUSTOM',
    eligibility_condition: 'Test condition',
    date_method: i === 0 ? 'START_DATE' : 'END_DATE',
  }));

describe('default milestone configurations (seeded, not hard-coded)', () => {
  it('Annexure 1 is 50/40/10 and Annexure 2 is 40/30/20/10, both active', async () => {
    const r = await t.as('super').get('/milestone-configs?status=ACTIVE');
    expect(r.status).toBe(200);
    const byCode = Object.fromEntries(
      (r.body.data as { annexure_code: string; items: { percentage: string }[] }[]).map((s) => [s.annexure_code, s.items.map((i) => Number(i.percentage))]),
    );
    expect(byCode.ANNEXURE_1).toEqual([50, 40, 10]);
    expect(byCode.ANNEXURE_2).toEqual([40, 30, 20, 10]);
  });
});

describe('milestone configuration rules', () => {
  it('a set that does not total 100% is saved as a draft but cannot be activated', async () => {
    const a1 = await annexureId(t.db, 'ANNEXURE_1');
    const draft = await t.as('super').post('/milestone-configs', { annexure_type_id: a1, name: 'Bad total', effective_from: '2030-01-01', items: items([50, 40]) });
    expect(draft.status).toBe(201);
    expect(draft.body.data.problems.join()).toMatch(/100/);
    const act = await t.as('super').post(`/milestone-configs/${draft.body.data.id}/activate`, {});
    expect(act.status).toBe(422);
  });

  it('an overlapping active version is refused unless the older one is superseded', async () => {
    const a1 = await annexureId(t.db, 'ANNEXURE_1');
    const draft = await t.as('super').post('/milestone-configs', { annexure_type_id: a1, name: 'New A1', effective_from: '2027-04-01', items: items([60, 40]) });
    expect(draft.body.data.problems).toEqual([]);
    const refused = await t.as('super').post(`/milestone-configs/${draft.body.data.id}/activate`, {});
    expect(refused.status).toBe(409);
    const ok = await t.as('super').post(`/milestone-configs/${draft.body.data.id}/activate`, { supersede: true });
    expect(ok.status).toBe(200);
    const all = await t.as('super').get(`/milestone-configs?annexure_type_id=${a1}&status=ACTIVE`);
    const old = (all.body.data as { version: number; effective_to: string | null }[]).find((s) => s.version === 1);
    expect(old?.effective_to).toBe('2027-03-31');
  });

  it('an active configuration cannot be edited', async () => {
    const list = await t.as('super').get('/milestone-configs?status=ACTIVE');
    const r = await t.as('super').put(`/milestone-configs/${list.body.data[0].id}`, { name: 'x y', effective_from: '2026-11-13', items: items([100]) });
    expect(r.status).toBe(409);
  });
});

describe('course financial configuration', () => {
  it('shows the rate excluding GST, GST and total; an inclusive rate keeps its total', async () => {
    const ids = await makeCourse(t);
    const id = await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_2', { fee_per_student: '11800' });
    const r = await t.as('super').get(`/financial-configs/${id}`);
    expect(r.body.data.rate.per_student).toEqual({ excl_gst: '10000.00', gst: '1800.00', incl_gst: '11800.00' });
  });

  it('two active versions cannot overlap; supersede ends the older one', async () => {
    const ids = await makeCourse(t);
    await makeFinancialConfig(t, ids.courseId, 'ANNEXURE_1');
    const draft = await t.as('super').post('/financial-configs', {
      course_id: ids.courseId,
      annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
      fee_per_student: '12000',
      gst_rate: '18',
      effective_from: '2027-06-01',
    });
    expect((await t.as('super').post(`/financial-configs/${draft.body.data.id}/activate`, {})).status).toBe(409);
    expect((await t.as('super').post(`/financial-configs/${draft.body.data.id}/activate`, { supersede: true })).status).toBe(200);
  });

  it('only users with the permission can change rates', async () => {
    const ids = await makeCourse(t);
    const r = await t.as('user').post('/financial-configs', {
      course_id: ids.courseId,
      annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
      fee_per_student: '1',
      effective_from: '2027-01-01',
    });
    expect(r.status).toBe(403);
  });

  it('a non-taxable configuration cannot carry GST', async () => {
    const ids = await makeCourse(t);
    const r = await t.as('super').post('/financial-configs', {
      course_id: ids.courseId,
      annexure_type_id: await annexureId(t.db, 'ANNEXURE_1'),
      fee_per_student: '1000',
      tax_treatment: 'EXEMPT',
      gst_rate: '18',
      effective_from: '2027-01-01',
    });
    expect(r.status).toBe(422);
  });
});
