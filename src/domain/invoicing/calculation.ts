import { dec, money, percentOf, ZERO, type Amount, type Dec } from '../../lib/money';

/*
 * Shared money calculations (decimal, half-up to the paisa). The Annexure services decide WHICH milestone, percentage and
 * quantity apply; these functions only do the arithmetic.
 *
 * A rate is entered either excluding GST (GST is added: Annexure-I bid) or including GST (the taxable value is taken out of
 * it: Annexure-II bid, OPEN_QUESTIONS Q-18).
 */
export interface RateTerms {
  fee_per_student: string;
  fee_includes_gst: boolean;
  pricing_method: string;
  billing_units: string | null;
  tax_treatment: string;
  gst_rate: string;
}

export interface Breakup {
  excl_gst: Amount;
  gst: Amount;
  incl_gst: Amount;
}

const rate = (t: RateTerms): Dec => (t.tax_treatment === 'TAXABLE' ? dec(t.gst_rate) : ZERO);

/* Splits a gross amount into taxable value and GST. */
export function split(gross: Dec, t: RateTerms): { taxable: Dec; gst: Dec } {
  const r = rate(t);
  if (t.fee_includes_gst && r.gt(0)) {
    const total = dec(money(gross));
    const taxable = dec(money(total.dividedBy(dec(1).plus(r.dividedBy(100)))));
    return { taxable, gst: total.minus(taxable) };
  }
  const taxable = dec(money(gross));
  return { taxable, gst: dec(money(percentOf(taxable, r))) };
}

const breakup = (gross: Dec, t: RateTerms): Breakup => {
  const { taxable, gst } = split(gross, t);
  return { excl_gst: money(taxable), gst: money(gst), incl_gst: money(taxable.plus(gst)) };
};

/* What one student is billed over the course: the rate, times the months or days when priced per month or day. */
export const valuePerStudent = (t: RateTerms): Dec =>
  t.pricing_method === 'PER_CANDIDATE' ? dec(t.fee_per_student) : dec(t.fee_per_student).times(t.billing_units ?? 0);

/* The rate per unit and per student, excluding GST, GST, and including GST (as the bids show them). */
export const rateBreakup = (t: RateTerms) => ({
  per_unit: breakup(dec(t.fee_per_student), t),
  per_student: breakup(valuePerStudent(t), t),
});

/*
 * The GST of an invoice (PRD §10.7, §20): place of supply in the seller's state → CGST + SGST at half the rate each; in another
 * state → IGST at the full rate (OPEN_QUESTIONS Q-11). Exempt, not applicable or a 0% rate → no GST.
 * - Rate excluding GST: each tax is worked out on the taxable value and rounded to the paisa.
 * - Rate including GST (Q-18): the total stays the quoted amount; taxable = total ÷ (1 + rate), GST = total − taxable; CGST is
 *   half of it rounded half-up, SGST the rest (they can differ by one paisa).
 */
export type SupplyType = 'INTRA_STATE' | 'INTER_STATE' | 'NO_GST';

export interface TaxBreakup {
  supply_type: SupplyType;
  taxable: Amount;
  cgst_rate: Amount;
  cgst: Amount;
  sgst_rate: Amount;
  sgst: Amount;
  igst_rate: Amount;
  igst: Amount;
  gst: Amount;
  total: Amount;
}

export function taxBreakup(gross: Dec, t: RateTerms, sellerStateCode: string, placeOfSupplyCode: string): TaxBreakup {
  const r = rate(t);
  const none = { cgst_rate: '0.00', cgst: '0.00', sgst_rate: '0.00', sgst: '0.00', igst_rate: '0.00', igst: '0.00' };
  if (r.isZero()) {
    const taxable = money(gross);
    return { supply_type: 'NO_GST', taxable, ...none, gst: '0.00', total: taxable };
  }
  const intra = sellerStateCode === placeOfSupplyCode;
  const half = r.dividedBy(2);
  let taxable: Dec;
  let cgst = ZERO;
  let sgst = ZERO;
  let igst = ZERO;
  if (t.fee_includes_gst) {
    const total = dec(money(gross));
    taxable = dec(money(total.dividedBy(dec(1).plus(r.dividedBy(100)))));
    const gst = total.minus(taxable);
    if (intra) {
      cgst = dec(money(gst.dividedBy(2)));
      sgst = gst.minus(cgst);
    } else igst = gst;
  } else {
    taxable = dec(money(gross));
    if (intra) {
      cgst = dec(money(percentOf(taxable, half)));
      sgst = cgst;
    } else igst = dec(money(percentOf(taxable, r)));
  }
  const gst = cgst.plus(sgst).plus(igst);
  return {
    supply_type: intra ? 'INTRA_STATE' : 'INTER_STATE',
    taxable: money(taxable),
    cgst_rate: intra ? money(half) : '0.00',
    cgst: money(cgst),
    sgst_rate: intra ? money(half) : '0.00',
    sgst: money(sgst),
    igst_rate: intra ? '0.00' : money(r),
    igst: money(igst),
    gst: money(gst),
    total: money(taxable.plus(gst)),
  };
}
