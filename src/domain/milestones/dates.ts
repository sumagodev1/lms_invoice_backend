import Decimal from 'decimal.js';
import { addDays, daysBetween } from '../../lib/dates';
import type { DateMethod, EligibilityType } from './types';

/*
 * The expected date of a milestone (PRD §6.3 "Percentage of Course Duration; Number of Days; Specific Due Date"; convention of
 * OPEN_QUESTIONS Q-16): computed from the batch's own start and end dates, never from a nominal month length.
 *
 *   START_DATE            start
 *   PERCENT_OF_DURATION   start + round-half-up((end − start) in days × value / 100)   01 Jan → 31 Mar at 50% = 15 Feb
 *   DAYS_FROM_START       start + value
 *   END_DATE              end
 *   DAYS_FROM_END         end + value
 *   FIXED_DATE            the fixed date
 *   DAYS_AFTER_PREVIOUS   the invoice before it + value: from its invoice date, or from its own expected date until it is issued
 *
 * null when a date it needs is missing.
 */
export function expectedDate(
  m: { date_method: DateMethod; date_value: string | null; fixed_date: string | null },
  batch: { start_date: string | null; end_date: string | null },
  /* The date of the milestone before it. */
  previous: string | null = null,
): string | null {
  const { start_date: start, end_date: end } = batch;
  const value = m.date_value === null ? null : new Decimal(m.date_value);
  switch (m.date_method) {
    case 'START_DATE':
      return start;
    case 'END_DATE':
      return end;
    case 'FIXED_DATE':
      return m.fixed_date;
    case 'DAYS_FROM_START':
      return start && value ? addDays(start, value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber()) : null;
    case 'DAYS_FROM_END':
      return end && value ? addDays(end, value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber()) : null;
    case 'DAYS_AFTER_PREVIOUS':
      return previous && value ? addDays(previous, value.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber()) : null;
    case 'PERCENT_OF_DURATION': {
      if (!start || !end || !value) return null;
      const days = new Decimal(daysBetween(start, end)).times(value).dividedBy(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      return addDays(start, days.toNumber());
    }
  }
}

/*
 * Whether a milestone belongs to the end of the batch, as its Annexure configures it: it is for the completion, or its date counts
 * from the end date (also through the milestone before it).
 */
export const onBatchEnd = (m: { eligibility_type: EligibilityType; date_method: DateMethod; date_value: string | null }, previous = false): boolean =>
  m.eligibility_type === 'COMPLETION' ||
  m.eligibility_type === 'COMPLETION_CERTIFICATION' ||
  m.date_method === 'END_DATE' ||
  m.date_method === 'DAYS_FROM_END' ||
  (m.date_method === 'PERCENT_OF_DURATION' && new Decimal(m.date_value ?? 0).gte(100)) ||
  (m.date_method === 'DAYS_AFTER_PREVIOUS' && previous);
