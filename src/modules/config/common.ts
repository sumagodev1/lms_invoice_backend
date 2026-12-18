import { AppError } from '../../http/errors';
import { displayDate } from '../../lib/format';

/* Effective-date ranges [from, to] (to empty = open-ended) overlap when each starts before the other ends. */
export const overlaps = (a: { from: string; to: string | null }, b: { from: string; to: string | null }): boolean =>
  a.from <= (b.to ?? '9999-12-31') && b.from <= (a.to ?? '9999-12-31');

export const assertRange = (from: string, to: string | null | undefined) => {
  if (to && to < from) throw AppError.validation([{ field: 'body.effective_to', message: 'Effective to cannot be before effective from' }]);
};

/* Why a version cannot be activated next to another active one, and what to do when the older one can be ended. */
export const overlapError = (o: { version: number; effective_from: string; effective_to: string | null }, from: string): AppError =>
  AppError.state(
    `Version ${o.version} is in force from ${displayDate(o.effective_from)}${o.effective_to ? ` to ${displayDate(o.effective_to)}` : ''} and overlaps this one.` +
      (o.effective_from < from ? ` Choose to end it on ${displayDate(dayBefore(from))}, or change the dates.` : ' Change the dates of this one.'),
  );

/* The day before a date, for closing a configuration that a new one supersedes. */
export const dayBefore = (date: string): string => new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
