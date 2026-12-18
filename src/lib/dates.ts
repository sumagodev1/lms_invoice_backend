import { env } from '../config/env';

/*
 * Calendar dates as the text YYYY-MM-DD, computed in UTC so that no time zone can shift a day. "Today" is the date in the
 * app's time zone (Asia/Kolkata), not the server's.
 */
const DAY = 86_400_000;
const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;

export const isIsoDate = (v: string): boolean => {
  const m = ISO.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === v;
};

const toUtc = (v: string): number => {
  if (!isIsoDate(v)) throw new Error(`Not a date: ${v}`);
  return Date.parse(`${v}T00:00:00Z`);
};

export const addDays = (date: string, days: number): string => new Date(toUtc(date) + days * DAY).toISOString().slice(0, 10);

/* Whole days from `a` to `b` (b − a). */
export const daysBetween = (a: string, b: string): number => Math.round((toUtc(b) - toUtc(a)) / DAY);

/* Today in the app's time zone; tests may fix it with setToday(). */
let fixedToday: string | null = null;
export const setToday = (date: string | null) => {
  fixedToday = date;
};
export function today(): string {
  if (fixedToday) return fixedToday;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: env.APP_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/* Reads a date in one of the configured formats of the third-party API; null when it is not a real date. */
export function parseDate(value: unknown, format: string): string | null {
  if (typeof value !== 'string' && !(value instanceof Date)) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const v = value.trim();
  let y: string | undefined, m: string | undefined, d: string | undefined;
  if (format === 'YYYY-MM-DD') [, y, m, d] = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(v) ?? [];
  else if (format === 'DD-MM-YYYY') [, d, m, y] = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(v) ?? [];
  else if (format === 'DD/MM/YYYY') [, d, m, y] = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v) ?? [];
  else if (format === 'MM/DD/YYYY') [, m, d, y] = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(v) ?? [];
  if (!y || !m || !d) return null;
  const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  return isIsoDate(iso) ? iso : null;
}
