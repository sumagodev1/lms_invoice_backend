import { describe, expect, it } from 'vitest';
import { rateBreakup, split } from '../src/domain/invoicing/calculation';
import { annexure1 } from '../src/domain/invoicing/annexure1';
import { annexure2 } from '../src/domain/invoicing/annexure2';
import { expectedDate } from '../src/domain/milestones/dates';
import { commonBlockers, deriveStatus } from '../src/domain/milestones/status';
import type { EligibilityContext, MilestoneTerms, VerificationKind, VerificationState } from '../src/domain/milestones/types';
import { dec } from '../src/lib/money';
import { placementPercentage } from '../src/modules/verifications/verifications.service';

const batch = { start_date: '2027-01-01', end_date: '2027-03-31' };
const m = (date_method: MilestoneTerms['date_method'], date_value: string | null = null, fixed_date: string | null = null) => ({ date_method, date_value, fixed_date });

describe('expected dates (Q-16)', () => {
  it('50% of 01 Jan → 31 Mar is 15 Feb', () => expect(expectedDate(m('PERCENT_OF_DURATION', '50'), batch)).toBe('2027-02-15'));
  it('start, end, days from start / end, fixed', () => {
    expect(expectedDate(m('START_DATE'), batch)).toBe('2027-01-01');
    expect(expectedDate(m('END_DATE'), batch)).toBe('2027-03-31');
    expect(expectedDate(m('DAYS_FROM_START', '10'), batch)).toBe('2027-01-11');
    expect(expectedDate(m('DAYS_FROM_END', '90'), batch)).toBe('2027-06-29');
    expect(expectedDate(m('FIXED_DATE', null, '2027-05-05'), batch)).toBe('2027-05-05');
  });
  it('a leap year counts its 29 February', () => expect(expectedDate(m('PERCENT_OF_DURATION', '50'), { start_date: '2028-01-01', end_date: '2028-03-31' })).toBe('2028-02-15'));
  it('half a day rounds up', () => expect(expectedDate(m('PERCENT_OF_DURATION', '50'), { start_date: '2027-01-01', end_date: '2027-01-04' })).toBe('2027-01-03'));
  it('unknown without the dates it needs', () => {
    expect(expectedDate(m('PERCENT_OF_DURATION', '50'), { start_date: '2027-01-01', end_date: null })).toBeNull();
    expect(expectedDate(m('START_DATE'), { start_date: null, end_date: null })).toBeNull();
  });
});

describe('milestone status', () => {
  const base = { today: '2027-01-10', upcomingWindowDays: 30, batchStatus: 'APPROVED', notEligible: false, invoice: null, blockers: [] };
  it('not due, upcoming, due', () => {
    expect(deriveStatus({ ...base, expectedDate: '2027-03-01' }).status).toBe('NOT_DUE');
    expect(deriveStatus({ ...base, expectedDate: '2027-02-01' }).status).toBe('UPCOMING');
    expect(deriveStatus({ ...base, expectedDate: '2027-01-10' })).toEqual({ status: 'DUE', canGenerate: true, blockers: [] });
  });
  it('due but blocked cannot generate', () => {
    const s = deriveStatus({ ...base, expectedDate: '2027-01-01', blockers: ['Completion verification has not been submitted'] });
    expect(s.status).toBe('DUE');
    expect(s.canGenerate).toBe(false);
  });
  it('not eligible and cancelled win over the date', () => {
    expect(deriveStatus({ ...base, expectedDate: '2027-01-01', notEligible: true }).status).toBe('NOT_ELIGIBLE');
    expect(deriveStatus({ ...base, expectedDate: '2027-01-01', batchStatus: 'CANCELLED' }).status).toBe('CANCELLED');
  });
  it('with an invoice: generated, partially paid, overdue, paid', () => {
    const inv = (received: string, due_date = '2027-02-01') => ({ total: '1000.00', received, due_date });
    expect(deriveStatus({ ...base, expectedDate: '2027-01-01', invoice: inv('0') }).status).toBe('GENERATED');
    expect(deriveStatus({ ...base, expectedDate: '2027-01-01', invoice: inv('400') }).status).toBe('PARTIALLY_PAID');
    expect(deriveStatus({ ...base, expectedDate: '2027-01-01', invoice: inv('400', '2027-01-05') }).status).toBe('OVERDUE');
    expect(deriveStatus({ ...base, expectedDate: '2027-01-01', invoice: inv('1000.00', '2027-01-05') }).status).toBe('PAID');
  });
  it('common blockers', () => {
    expect(commonBlockers({ batchStatus: 'DRAFT', expectedDate: '2027-02-01', today: '2027-01-10', invoiceQuantity: 0 })).toEqual([
      'The batch is not approved',
      'Not due before 01/02/2027',
      'The invoice quantity must be more than 0',
    ]);
  });
});

const item = (over: Partial<MilestoneTerms>): MilestoneTerms => ({
  sequence: 1,
  code: 'M1',
  name: 'Milestone',
  description: null,
  percentage: '50.00',
  eligibility_type: 'CUSTOM',
  eligibility_condition: 'Condition',
  date_method: 'START_DATE',
  date_value: null,
  fixed_date: null,
  required_verifications: [],
  required_documents: [],
  requires_approval: true,
  placement_threshold: null,
  not_payable_after_days: null,
  payment_terms_days: null,
  ...over,
});

const ctx = (list: Partial<VerificationState>[], today = '2027-07-01'): EligibilityContext => ({
  today,
  batch: { status: 'APPROVED', ...batch },
  verifications: new Map(
    list.map((v) => [v.kind as VerificationKind, { status: 'APPROVED', event_date: '2027-01-01', documents: [], placement_percentage: null, ...v } as VerificationState]),
  ),
});

describe('Annexure 1 and Annexure 2 rules stay apart', () => {
  it('Annexure 1 completion needs both completion and certification', () => {
    const m2 = item({ eligibility_type: 'COMPLETION_CERTIFICATION' });
    expect(annexure1.conditionBlockers(m2, ctx([{ kind: 'COMPLETION' }]))).toEqual(['Certification verification has not been submitted']);
    expect(annexure1.conditionBlockers(m2, ctx([{ kind: 'COMPLETION' }, { kind: 'CERTIFICATION' }]))).toEqual([]);
  });
  it('Annexure 2 completion needs completion only, and has no certification type', () => {
    expect(annexure2.conditionBlockers(item({ eligibility_type: 'COMPLETION' }), ctx([{ kind: 'COMPLETION' }]))).toEqual([]);
    expect(annexure2.validateSet([item({ eligibility_type: 'COMPLETION_CERTIFICATION', percentage: '100.00' })]).join()).toMatch(/not used by Annexure 2/);
  });
  it('Annexure 1 starts with commencement; Annexure 2 has no commencement type', () => {
    expect(annexure1.validateSet([item({ eligibility_type: 'PLACEMENT', placement_threshold: '75' })]).join()).toMatch(/starts with the training commencement/);
    expect(annexure2.validateSet([item({ eligibility_type: 'COMMENCEMENT' })]).join()).toMatch(/not used by Annexure 2/);
  });
  it('placement below the threshold blocks; at the threshold it does not', () => {
    const m4 = item({ eligibility_type: 'PLACEMENT', placement_threshold: '75.00' });
    expect(annexure2.conditionBlockers(m4, ctx([{ kind: 'PLACEMENT', placement_percentage: '74.99' }]))).toEqual(['Placement 74.99% is below the required 75.00%']);
    expect(annexure2.conditionBlockers(m4, ctx([{ kind: 'PLACEMENT', placement_percentage: '75.00' }]))).toEqual([]);
    expect(annexure1.conditionBlockers(m4, ctx([{ kind: 'PLACEMENT', placement_percentage: '74.00' }]))).toHaveLength(1);
  });
  it('a verification waiting for approval blocks when the milestone needs approval', () => {
    const m1 = item({ eligibility_type: 'COMMENCEMENT' });
    expect(annexure1.conditionBlockers(m1, ctx([{ kind: 'COMMENCEMENT', status: 'SUBMITTED' }]))).toEqual(['Commencement verification is waiting for approval']);
    expect(annexure1.conditionBlockers({ ...m1, requires_approval: false }, ctx([{ kind: 'COMMENCEMENT', status: 'SUBMITTED' }]))).toEqual([]);
  });
  it('a required document must be attached', () => {
    const m4 = item({ eligibility_type: 'PLACEMENT', placement_threshold: '75', required_documents: [{ code: 'PLACEMENT_EVIDENCE', label: 'Placement evidence' }] });
    expect(annexure1.conditionBlockers(m4, ctx([{ kind: 'PLACEMENT', placement_percentage: '80.00' }]))).toEqual(['Document missing: Placement evidence']);
    expect(annexure1.conditionBlockers(m4, ctx([{ kind: 'PLACEMENT', placement_percentage: '80.00', documents: ['PLACEMENT_EVIDENCE'] }]))).toEqual([]);
  });
});

describe('placement percentage (PRD §6.2)', () => {
  it('no double counting of candidates in both', () => {
    expect(placementPercentage({ successful_candidates: 40, employed: 25, self_employed: 8, in_both: 3 })).toBe('75.00');
  });
  it('rounds half-up to 2 places', () => {
    expect(placementPercentage({ successful_candidates: 3, employed: 2, self_employed: 0, in_both: 0 })).toBe('66.67');
    expect(placementPercentage({ successful_candidates: 8, employed: 6, self_employed: 0, in_both: 0 })).toBe('75.00');
  });
});

describe('money', () => {
  const t = { fee_per_student: '10000.00', fee_includes_gst: false, pricing_method: 'PER_CANDIDATE', billing_units: null, tax_treatment: 'TAXABLE', gst_rate: '18' };
  it('GST added to a rate excluding GST (Annexure-I)', () => {
    expect(rateBreakup(t).per_student).toEqual({ excl_gst: '10000.00', gst: '1800.00', incl_gst: '11800.00' });
  });
  it('GST taken out of a rate including GST (Annexure-II, Q-18), total unchanged', () => {
    const b = rateBreakup({ ...t, fee_includes_gst: true }).per_student;
    expect(b).toEqual({ excl_gst: '8474.58', gst: '1525.42', incl_gst: '10000.00' });
  });
  it('no floating-point drift', () => {
    const { taxable, gst } = split(dec('0.1').plus('0.2'), { ...t, gst_rate: '0' });
    expect(taxable.toFixed(2)).toBe('0.30');
    expect(gst.toFixed(2)).toBe('0.00');
  });
});
