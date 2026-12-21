import { z } from 'zod';
import { json, rows, transaction, type Db } from '../../db/database';
import { Api, by } from '../../http/api';
import { ok } from '../../http/respond';
import { hasChange, NO_CHANGE, sacCode } from '../../http/schemas';
import { formatProblem, invoiceFormatProblem } from '../../domain/numbering';
import { basisProblem, descriptionProblem } from '../../domain/invoicing/rules';
import { audit } from '../../lib/audit';

/*
 * Settings that carry the defaults of the open business questions (docs/OPEN_QUESTIONS.md), so that a confirmed answer is a
 * change on screen, not in code.
 */
export const SETTINGS = {
  /* Q-5: a milestone is Upcoming this many days before its expected date. */
  upcoming_window_days: z.number().int().min(0).max(365),
  /* Q-19: payment is due this many days after the invoice date (unless the milestone says otherwise). */
  payment_terms_days: z.number().int().min(0).max(365),
  /* Q-1: the first invoice quantity of a milestone. */
  invoice_quantity_default: z.enum(['APPROVED_ELSE_ORIGINAL', 'ORIGINAL']),
  /* Q-63: an invoice waits until the verifications of its milestone are approved (false = its day in the Annexure is enough). */
  invoice_needs_verification: z.boolean(),
  /* Q-25: the user who submitted a verification may also approve it (false = another user must approve). */
  verification_self_approval: z.boolean(),
  /* Q-29: the quantity a PO is valued on: the original batch quantity, or the approved candidates when recorded. */
  po_quantity_basis: z.enum(['ORIGINAL', 'APPROVED_ELSE_ORIGINAL']),
  /* Q-10: the invoice number format, e.g. INV/{FY}/{SEQ:4}; at most 16 characters once filled in (domain/numbering.ts). */
  invoice_number_format: z.string().trim().refine((v) => invoiceFormatProblem(v) === null, (v) => ({ message: invoiceFormatProblem(v) ?? 'Invalid format' })),
  /* Q-41: the accounting code for services printed on tax invoices, unless the course has its own. None is printed when empty. */
  invoice_sac_code: sacCode.nullable(),
  /* PRD §10.8–10.9: printed on tax invoices when set. */
  invoice_terms: z.string().trim().max(6000).nullable(),
  invoice_footer: z.string().trim().max(500).nullable(),
  /* The tax invoice of the sample of 2026-12-21 (OPEN_QUESTIONS Q-64): the programme in its heading, the basis under the
     amounts and the declaration, each in its own wording. Basis and declaration are left out when empty. */
  invoice_programme: z.string().trim().min(1).max(300).refine((v) => descriptionProblem(v) === null, (v) => ({ message: descriptionProblem(v) ?? 'Invalid wording' })),
  invoice_basis: z.string().trim().max(1000).refine((v) => basisProblem(v) === null, (v) => ({ message: basisProblem(v) ?? 'Invalid wording' })).nullable(),
  invoice_declaration: z.string().trim().max(1000).nullable(),
  /* Q-33: the transaction number of each payment and reversal, e.g. SARTHI/PAY/{FY}/{SEQ:5}. */
  payment_number_format: z.string().trim().refine((v) => formatProblem(v) === null, (v) => ({ message: formatProblem(v) ?? 'Invalid format' })),
  /* Q-34: the payment modes offered when a payment is recorded (codes, e.g. NEFT, CHEQUE). */
  payment_modes: z
    .array(z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,30}$/, 'A payment mode is a code of 2 to 30 letters, digits or _'))
    .min(1, 'Keep at least one payment mode')
    .max(30)
    .refine((v) => new Set(v).size === v.length, 'Each payment mode once'),
  /* Q-35: a payment may be more than what is outstanding on the invoice (false = refused). */
  payment_allow_overpayment: z.boolean(),
  /* Q-65: a started batch waits until a person configures it, even when its course has a fee (false = the fee of the course
     starts its later batches by themselves). */
  configure_each_batch: z.boolean(),
  /* Q-66: an invoice is issued only with its Engagement Order and Batch-wise Order (number and date); Generate invoice asks for
     what is empty (false = printed empty). */
  invoice_references_required: z.boolean(),
} as const;

export type Settings = { [K in keyof typeof SETTINGS]: z.infer<(typeof SETTINGS)[K]> };

const DEFAULTS: Settings = { upcoming_window_days: 30, payment_terms_days: 30, invoice_quantity_default: 'APPROVED_ELSE_ORIGINAL',
  invoice_needs_verification: false,
  verification_self_approval: true,
  po_quantity_basis: 'ORIGINAL',
  invoice_number_format: 'INV/{FY}/{SEQ:4}',
  invoice_sac_code: null,
  invoice_terms: null,
  invoice_footer: null,
  invoice_programme: '{COURSE} ({ANNEXURE}) – {DURATION}',
  invoice_basis:
    'Basis: {PERCENTAGE}% of the total programme value of Batch {BATCH} ({QUANTITY} candidates x Rs. {RATE} excl. GST; Rs. {RATE_WITH_GST} incl. GST per {UNIT}), payable on {MILESTONE} as per the MoU and the {ANNEXURE} financial bid.',
  invoice_declaration: 'We declare that this invoice shows the actual price of the services described and that all particulars are true and correct.',
  payment_number_format: 'SARTHI/PAY/{FY}/{SEQ:5}',
  payment_modes: ['NEFT', 'RTGS', 'IMPS', 'UPI', 'CHEQUE', 'DEMAND_DRAFT', 'OTHER'],
  payment_allow_overpayment: false,
  configure_each_batch: true,
  invoice_references_required: true,
};

export async function getSettings(db?: Db): Promise<Settings> {
  const r = await rows<{ key: string; value: unknown }>('SELECT key, value FROM settings', [], db);
  const out: Record<string, unknown> = { ...DEFAULTS };
  for (const { key, value } of r) {
    const schema = SETTINGS[key as keyof Settings];
    if (schema?.safeParse(value).success) out[key] = value;
  }
  return out as Settings;
}

export const settingsApi = new Api('Settings');

settingsApi.get('/settings', { auth: 'user', summary: 'The settings (open-question defaults)', returns: 'Settings' }, async ({ res }) =>
  ok(res, await getSettings()),
);

settingsApi.patch(
  '/settings',
  {
    auth: 'user',
    can: 'settings.configure',
    summary: 'Changes settings',
    body: z.object(SETTINGS).partial().strict().refine(hasChange, NO_CHANGE),
  },
  async (c) => {
    const result = await transaction(async (tx) => {
      const before = await getSettings(tx);
      for (const [key, value] of Object.entries(c.body)) {
        if (value === undefined) continue;
        await tx.query(
          `INSERT INTO settings (key, value, updated_at, updated_by) VALUES ($1, $2::jsonb, now(), $3)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
          [key, json(value), by(c).id],
        );
      }
      const after = await getSettings(tx);
      await audit(tx, by(c), { action: 'settings.update', entity: 'settings', before, after });
      return { before, after };
    });
    /* What may be invoiced changes with it: at once, not at the next hourly run (which tries again if this fails). */
    if (result.before.invoice_needs_verification !== result.after.invoice_needs_verification) {
      const { jobOf, runJob } = await import('../../jobs/jobs');
      await runJob(jobOf('milestone-refresh')!);
    }
    ok(c.res, result.after, 'Settings saved');
  },
);
