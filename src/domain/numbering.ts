import { one, type Db } from '../db/database';

/*
 * Document numbers (PRD §16): a configurable format such as SARTHI/PO/{FY}/{SEQ:4} (OPEN_QUESTIONS Q-10).
 *
 *   {FY}    Indian financial year of the document date, April to March: 2026-27
 *   {YYYY}  year, {YY} two-digit year, {MM} month of the document date
 *   {SEQ}   the counter; {SEQ:4} zero-padded to 4 digits (1 to 8). Exactly one per format.
 *
 * Anything else may be letters, digits and / - _ . (no spaces). The counter belongs to the number with its counter left out
 * ("SARTHI/PO/2026-27/{SEQ}"), so each financial year starts again at 1 when the format has {FY}, and changing the padding
 * never starts a second counter for the same numbers.
 */
const TOKEN = /\{(FY|YYYY|YY|MM|SEQ(?::([1-8]))?)\}/g;
const PLAIN = /^[A-Za-z0-9/_.-]*$/;

export function formatProblem(format: string): string | null {
  if (format.length < 3 || format.length > 60) return 'The number format must be 3 to 60 characters';
  const seq = [...format.matchAll(TOKEN)].filter((m) => m[1]!.startsWith('SEQ'));
  if (seq.length !== 1) return 'The number format must contain the counter {SEQ} (or {SEQ:4} for 4 digits) exactly once';
  if (!PLAIN.test(format.replace(TOKEN, ''))) return 'Use only letters, digits, / - _ . and the tokens {FY} {YYYY} {YY} {MM} {SEQ}';
  return null;
}

/*
 * A tax invoice number has at most 16 characters: letters, digits, - and / (CGST Rule 46(b)). A format must leave room for
 * at least 9,999 invoices; when a counter outgrows it, issuing stops instead of making a number that is too long.
 */
export const INVOICE_NUMBER_MAX = 16;
export function invoiceFormatProblem(format: string): string | null {
  const problem = formatProblem(format);
  if (problem) return problem;
  if (/[_.]/.test(format)) return 'An invoice number may have only letters, digits, / and - (GST rule)';
  const example = renderNumber(format, '2026-12-18', 9999);
  return example.length > INVOICE_NUMBER_MAX
    ? `An invoice number may have at most ${INVOICE_NUMBER_MAX} characters (GST rule); this format makes ${example.length}, such as ${example}`
    : null;
}

/* The Indian financial year of a date: 2026-12-18 → 2026-27; 2027-03-31 → 2026-27; 2027-04-01 → 2027-28. */
export function financialYear(date: string): string {
  const y = Number(date.slice(0, 4));
  const start = Number(date.slice(5, 7)) >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

const dateToken = (token: string, date: string): string =>
  token === 'FY' ? financialYear(date) : token === 'YYYY' ? date.slice(0, 4) : token === 'YY' ? date.slice(2, 4) : date.slice(5, 7);

/* The counter's key: the format with the date tokens filled in and the counter as {SEQ}. */
export const numberScope = (format: string, date: string): string =>
  format.replace(TOKEN, (_m, token: string) => (token.startsWith('SEQ') ? '{SEQ}' : dateToken(token, date)));

export const renderNumber = (format: string, date: string, value: number): string =>
  format.replace(TOKEN, (_m, token: string, pad?: string) =>
    token.startsWith('SEQ') ? String(value).padStart(pad ? Number(pad) : 1, '0') : dateToken(token, date),
  );

/* A tax invoice number typed by a user (OPEN_QUESTIONS Q-77): what the GST rule allows. */
export const INVOICE_NUMBER = new RegExp(`^[A-Za-z0-9/-]{1,${INVOICE_NUMBER_MAX}}$`);

/* The number nextNumber would give now, to show it first. Nothing is counted: another document may still take it. */
export async function peekNumber(db: Db, series: string, format: string, date: string, taken: (candidate: string) => Promise<boolean>): Promise<string> {
  const last = (await one<{ last_value: number }>('SELECT last_value FROM number_sequences WHERE series = $1 AND scope = $2', [series, numberScope(format, date)], db))?.last_value ?? 0;
  for (let n = last + 1; n <= last + 1000; n++) {
    const candidate = renderNumber(format, date, n);
    if (!(await taken(candidate))) return candidate;
  }
  throw new Error(`No free number in ${numberScope(format, date)}`);
}

/*
 * The next number of a series, inside the caller's transaction: the counter row stays locked until it ends, so numbers are
 * handed out one at a time, and a rollback gives the number back. `taken` says whether a number is already in use (two
 * different formats can make the same text): such a number is skipped.
 */
export async function nextNumber(
  db: Db,
  series: string,
  format: string,
  date: string,
  taken: (candidate: string) => Promise<boolean>,
): Promise<string> {
  const problem = formatProblem(format);
  if (problem) throw new Error(problem);
  const scope = numberScope(format, date);
  for (let attempt = 0; attempt < 1000; attempt++) {
    const r = (await one<{ last_value: number }>(
      `INSERT INTO number_sequences (series, scope, last_value) VALUES ($1, $2, 1)
       ON CONFLICT (series, scope) DO UPDATE SET last_value = number_sequences.last_value + 1, updated_at = now()
       RETURNING last_value`,
      [series, scope],
      db,
    ))!;
    const candidate = renderNumber(format, date, r.last_value);
    if (!(await taken(candidate))) return candidate;
  }
  throw new Error(`No free number in ${scope}`);
}
