import Decimal from 'decimal.js';

/*
 * Money and percentages: decimal arithmetic only (BR-28). Amounts are rounded half-up to the paisa; values travel as strings
 * ("1234.50") between the database, the services and the client, never as JavaScript floats.
 */
const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Dec = InstanceType<typeof D>;
export type Amount = string;

export const dec = (v: Decimal.Value): Dec => new D(v);
export const ZERO = dec(0);

/* Rounded to 2 places, as text "1234.50". */
export const money = (v: Decimal.Value): Amount => dec(v).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

export const sum = (values: Decimal.Value[]): Dec => values.reduce<Dec>((t, v) => t.plus(v), ZERO);

/* value × percent / 100, unrounded. */
export const percentOf = (value: Decimal.Value, percent: Decimal.Value): Dec => dec(value).times(percent).dividedBy(100);

/* part / whole × 100, rounded to 2 places (0 when the whole is 0). */
export const percentage = (part: Decimal.Value, whole: Decimal.Value): Amount =>
  dec(whole).isZero() ? '0.00' : money(dec(part).dividedBy(whole).times(100));

export const isMoney = (v: string) => /^-?\d{1,12}(\.\d{1,2})?$/.test(v);
