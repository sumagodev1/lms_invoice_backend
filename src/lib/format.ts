import { dec } from './money';

/*
 * How amounts and dates are printed (PDFs, exports): Indian digit grouping (1,68,000.00), dates as DD/MM/YYYY, and the amount
 * in words with lakh and crore (Rupees One Lakh Sixty Eight Thousand and Fifty Paise Only).
 */
export function inr(amount: string, symbol = false): string {
  const fixed = dec(amount).toDecimalPlaces(2).toFixed(2);
  const negative = fixed.startsWith('-');
  const [whole = '0', paise = '00'] = fixed.replace('-', '').split('.');
  const last3 = whole.slice(-3);
  const rest = whole.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  const grouped = rest ? `${rest},${last3}` : last3;
  return `${negative ? '-' : ''}${symbol ? '₹ ' : ''}${grouped}.${paise}`;
}

export const displayDate = (iso: string | null | undefined): string =>
  iso && /^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '-';

const ONES = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen',
  'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];

const upTo99 = (n: number): string => (n < 20 ? ONES[n]! : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`);

const upTo999 = (n: number): string => {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? upTo99(r) : ''].filter(Boolean).join(' ');
};

/* A whole number in Indian words: crore, lakh, thousand, hundred. */
export function indianWords(n: number): string {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Not a whole amount: ${n}`);
  if (n === 0) return 'Zero';
  const crore = Math.floor(n / 10_000_000);
  const lakh = Math.floor((n % 10_000_000) / 100_000);
  const thousand = Math.floor((n % 100_000) / 1000);
  const rest = n % 1000;
  return [
    crore ? `${indianWords(crore)} Crore` : '',
    lakh ? `${upTo99(lakh)} Lakh` : '',
    thousand ? `${upTo99(thousand)} Thousand` : '',
    rest ? upTo999(rest) : '',
  ]
    .filter(Boolean)
    .join(' ');
}

const inWords = (amount: string): { rupees: string; paise: string } => {
  const [rupees = '0', paise = '00'] = dec(amount).abs().toDecimalPlaces(2).toFixed(2).split('.');
  return { rupees: indianWords(Number(rupees)), paise: Number(paise) ? ` and ${upTo99(Number(paise))} Paise` : '' };
};
export function amountInWords(amount: string): string {
  const w = inWords(amount);
  return `Rupees ${w.rupees}${w.paise} Only`;
}
/* As the sample tax invoice puts it: One Lakh Eight Thousand Three Hundred Sixty Three Rupees and Thirty Three Paise Only. */
export function invoiceAmountInWords(amount: string): string {
  const w = inWords(amount);
  return `${w.rupees} Rupees${w.paise} Only`;
}

/*
 * An address as it is printed: the line breaks that were entered stay, without stray spaces; a longer line is broken after its
 * commas. The panel does the same (invoice_front, src/format.ts).
 */
export const addressLines = (address: string, most = 40): string[] =>
  address
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .flatMap((l) => {
      if (l.length <= most) return [l];
      const out: string[] = [];
      for (const part of l.replace(/,\s+|,(?=\D)/g, ',\n').split('\n')) {
        const last = out[out.length - 1];
        if (last !== undefined && last.length + 1 + part.length <= most) out[out.length - 1] = `${last} ${part}`;
        else out.push(part);
      }
      return out;
    });

/* A batch as every message and report names it: its batch id first, which identifies it, then its name (OPEN_QUESTIONS Q-26). */
export const batchText = (b: { external_code?: string | null; name?: string | null }, without = ''): string => [b.external_code, b.name].filter(Boolean).join(' · ') || without;
