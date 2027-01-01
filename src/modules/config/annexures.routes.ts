import multer from 'multer';
import { z } from 'zod';
import { env } from '../../config/env';
import { json, one, rows, transaction, type Db } from '../../db/database';
import { Api, by } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { created, ok } from '../../http/respond';
import { flag, hasChange, idParams, NO_CHANGE, optionalText, text, uuid } from '../../http/schemas';
import { audit, changes } from '../../lib/audit';
import { followUp } from '../batches/start';
import { annexureRowsService } from './annexure-rows.service';
import { item } from './milestones.routes';
import { copyTerms } from './milestones.service';
import { workflowOf } from '../../domain/invoicing';
import { descriptionProblem, placementOnly, type AnnexureRules } from '../../domain/invoicing/rules';
import { STANDARD_RULES } from '../../domain/invoicing/standard';
import { ELIGIBILITY_TYPES, VERIFICATION_KINDS, type MilestoneTerms } from '../../domain/milestones/types';

/*
 * Annexure types (PRD §6, §7.1). Annexure 1 and 2, with the invoice service that handles each (`workflow`), are part of the
 * module; a user adds as many more as needed, which all use the STANDARD service (OPEN_QUESTIONS Q-46).
 * Everything that service works by is configured: name, description, status, the rules on its milestones and the wording of
 * the invoice here, and the milestones themselves in the milestone configurations. Batches keep the rules they started with.
 */
export const annexuresApi = new Api('Configuration: Annexure types');

interface AnnexureRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  workflow: string;
  is_active: boolean;
  rules: AnnexureRules;
  invoice_description: string;
  active_milestone_sets: number;
  batches: number;
  /* Why it cannot be deleted; null: it can. */
  delete_problem: string | null;
}

/*
 * Only an Annexure nothing was ever made with can be deleted (OPEN_QUESTIONS Q-67). What refers to it is history (batches, also
 * deleted drafts, their terms and invoices, course fees, PO templates) and stays; Annexure 1 and 2 have a service of their own.
 */
const DELETE_PROBLEM = `CASE
      WHEN t.workflow <> 'STANDARD' THEN 'It is one of the two Annexures this system is built on.'
      WHEN EXISTS (SELECT 1 FROM invoices i WHERE i.annexure_type_id = t.id) THEN 'Invoices have been issued under it.'
      WHEN EXISTS (SELECT 1 FROM batches b WHERE b.annexure_type_id = t.id AND b.deleted_at IS NULL)
        OR EXISTS (SELECT 1 FROM batch_financial_snapshots s WHERE s.annexure_type_id = t.id) THEN 'Batches use it, or have used it.'
      WHEN EXISTS (SELECT 1 FROM batches b WHERE b.annexure_type_id = t.id) THEN 'A deleted draft batch used it, and is kept as history.'
      WHEN EXISTS (SELECT 1 FROM course_financial_configs f WHERE f.annexure_type_id = t.id) THEN 'Course fees have been entered for it.'
      WHEN EXISTS (SELECT 1 FROM po_templates p WHERE p.annexure_type_id = t.id) THEN 'A PO template was made for it.'
    END`;

const SELECT = `SELECT t.id, t.code, t.name, t.description, t.workflow, t.is_active, t.rules, t.invoice_description,
    (SELECT count(*) FROM milestone_config_sets s WHERE s.annexure_type_id = t.id AND s.annexure_row_id IS NULL AND s.status = 'ACTIVE')::int AS active_milestone_sets,
    (SELECT count(*) FROM batches b WHERE b.annexure_type_id = t.id AND b.deleted_at IS NULL)::int AS batches,
    ${DELETE_PROBLEM} AS delete_problem
  FROM annexure_types t`;
const read = async (where: string, params: unknown[] = [], db?: Db) =>
  (await rows<AnnexureRow>(`${SELECT} ${where}`, params, db)).map((a) => ({ ...a, rules: placementOnly(a.rules) }));

/* Only the placement is verified (OPEN_QUESTIONS Q-68): other kinds, from rules saved before, are dropped. */
const kinds = z.array(z.enum(VERIFICATION_KINDS)).max(VERIFICATION_KINDS.length).transform((list) => list.filter((k) => k === 'PLACEMENT'));
const rulesSchema = z
  .object({
    milestone_types: z
      .object(Object.fromEntries(ELIGIBILITY_TYPES.map((t) => [t, kinds.optional()])) as Record<(typeof ELIGIBILITY_TYPES)[number], z.ZodOptional<typeof kinds>>)
      .strict(),
    first_milestone: z.enum(ELIGIBILITY_TYPES).nullable(),
    placement_last: flag('placement_last'),
  })
  .strict()
  .superRefine((r, ctx) => {
    const used = r.milestone_types;
    if (!Object.values(used).some(Boolean)) ctx.addIssue({ code: 'custom', path: ['milestone_types'], message: 'Choose at least one milestone type' });
    /* The placement % is part of that verification: without it the threshold could never be checked (BR-12). */
    if (used.PLACEMENT && !used.PLACEMENT.includes('PLACEMENT')) ctx.addIssue({ code: 'custom', path: ['milestone_types'], message: 'A placement milestone always needs the placement verification' });
    if (r.first_milestone && !used[r.first_milestone]) ctx.addIssue({ code: 'custom', path: ['first_milestone'], message: 'The first milestone must be of a type this Annexure uses' });
  });

/* What in the active milestone configurations of an Annexure does not fit its rules: such rules are not saved. */
async function misfits(db: Db, a: AnnexureRow): Promise<string[]> {
  const sets = await rows<{ name: string; version: number; items: MilestoneTerms[] }>(
    `SELECT s.name, s.version, (SELECT json_agg(json_build_object('sequence', i.sequence, 'code', i.code, 'eligibility_type', i.eligibility_type,
        'date_method', i.date_method)) FROM milestone_config_items i WHERE i.set_id = s.id) AS items
     FROM milestone_config_sets s WHERE s.annexure_type_id = $1 AND s.annexure_row_id IS NULL AND s.status = 'ACTIVE' ORDER BY s.name, s.version`,
    [a.id],
    db,
  );
  return sets.flatMap((s) => workflowOf(a).validateSet(s.items).map((p) => `"${s.name}" version ${s.version}: ${p}`));
}

annexuresApi.get(
  '/annexure-types',
  {
    auth: 'user',
    can: ['annexure_config.view', 'batches.view', 'financial_config.view', 'milestone_config.view'],
    summary: 'The Annexure types',
  },
  async ({ res }) => ok(res, await read('ORDER BY t.code')),
);

/* ANNEXURE_3 from "Annexure 3"; a number is added when the code is taken. */
async function codeFor(db: Db, name: string): Promise<string> {
  const base = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 26) || 'ANNEXURE';
  const taken = new Set((await rows<{ code: string }>('SELECT code FROM annexure_types', [], db)).map((r) => r.code));
  if (base.length > 1 && !taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
}

const named = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    if (violated(err) === 'uq_annexure_types_name') throw AppError.duplicate('An Annexure with this name already exists');
    throw err;
  });

annexuresApi.post(
  '/annexure-types',
  {
    auth: 'user',
    can: 'annexure_config.configure',
    summary: 'Adds an Annexure: empty, or like another one, whose rules, wording and payment terms (as a draft) it then starts with',
    status: 201,
    body: z.object({ name: text('Name', 2, 80), description: optionalText('Description', 1000).optional(), copy_from: uuid.optional() }).strict(),
  },
  async (c) => {
    const result = await named(() =>
      transaction(async (tx) => {
        const from = c.body.copy_from ? (await read('WHERE t.id = $1', [c.body.copy_from], tx))[0] : null;
        if (c.body.copy_from && !from) throw AppError.validation([{ field: 'body.copy_from', message: 'Choose an existing Annexure' }]);
        const r = (await one<{ id: string }>(
          `INSERT INTO annexure_types (code, name, description, workflow, rules, invoice_description, created_by, updated_by)
           VALUES ($1, $2, $3, 'STANDARD', $4::jsonb, coalesce($5, (SELECT invoice_description FROM annexure_types WHERE code = 'ANNEXURE_1')), $6, $6)
           RETURNING id`,
          [await codeFor(tx, c.body.name), c.body.name, c.body.description ?? null, json(from?.rules ?? STANDARD_RULES), from?.invoice_description ?? null, by(c).id],
          tx,
        ))!;
        const draft = from ? await copyTerms(tx, by(c), from.id, r.id, c.body.name) : null;
        const added = (await read('WHERE t.id = $1', [r.id], tx))[0]!;
        await audit(tx, by(c), { action: 'annexure.create', entity: 'annexure_type', recordId: r.id, after: { ...added, copied_from: from?.name ?? null } });
        return { ...added, draft_set_id: draft };
      }),
    );
    created(c.res, result, 'Annexure added');
  },
);

annexuresApi.patch(
  '/annexure-types/:id',
  {
    auth: 'user',
    can: 'annexure_config.configure',
    summary: 'Changes an Annexure type: name, description, status, the rules on its milestones, the wording on the invoice',
    params: idParams,
    notFound: 'Annexure type not found',
    body: z
      .object({
        name: text('Name', 2, 80),
        description: optionalText('Description', 1000),
        is_active: flag('is_active'),
        rules: rulesSchema,
        invoice_description: text('Wording on the invoice', 3, 400).superRefine((v, ctx) => {
          const message = descriptionProblem(v);
          if (message) ctx.addIssue({ code: 'custom', message });
        }),
      })
      .partial()
      .strict()
      .refine(hasChange, NO_CHANGE),
  },
  async (c) => {
    const result = await named(() => transaction(async (tx) => {
      const before = (await read('WHERE t.id = $1 FOR UPDATE OF t', [c.params.id], tx))[0];
      if (!before) throw AppError.notFound('Annexure type not found');
      await tx.query(
        `UPDATE annexure_types SET name = $2, description = $3, is_active = $4, rules = $5::jsonb, invoice_description = $6,
           updated_at = now(), updated_by = $7
         WHERE id = $1`,
        [
          c.params.id,
          c.body.name ?? before.name,
          c.body.description === undefined ? before.description : c.body.description,
          c.body.is_active ?? before.is_active,
          json(c.body.rules ?? before.rules),
          c.body.invoice_description ?? before.invoice_description,
          by(c).id,
        ],
      );
      const after = (await read('WHERE t.id = $1', [c.params.id], tx))[0]!;
      if (c.body.rules) {
        const problems = await misfits(tx, after);
        if (problems.length)
          throw AppError.validation(
            problems.map((message) => ({ message })),
            'An active milestone configuration does not fit these rules. Activate a version that fits and deactivate the old one first.',
          );
      }
      const d = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
      await audit(tx, by(c), { action: 'annexure.update', entity: 'annexure_type', recordId: c.params.id, before: d.before, after: d.after });
      return after;
    }));
    ok(c.res, result, 'Annexure type saved');
  },
);

annexuresApi.delete(
  '/annexure-types/:id',
  {
    auth: 'user',
    can: 'annexure_config.delete',
    summary: 'Deletes an Annexure nothing was ever made with, and its payment terms; any other one can only be switched off',
    params: idParams,
    notFound: 'Annexure type not found',
  },
  async (c) => {
    await transaction(async (tx) => {
      /* Locked first, so that a batch or a course fee made at this moment is seen, or waits and is refused. */
      await tx.query('SELECT 1 FROM annexure_types WHERE id = $1 FOR UPDATE', [c.params.id]);
      const [a] = await read('WHERE t.id = $1', [c.params.id], tx);
      if (!a) throw AppError.notFound('Annexure type not found');
      if (a.delete_problem) throw AppError.state(`${a.name} cannot be deleted. ${a.delete_problem} Switch it off instead.`);
      const { delete_problem: _none, ...before } = a;
      const terms = await rows(
        `SELECT s.*, (SELECT json_agg(i ORDER BY i.sequence) FROM milestone_config_items i WHERE i.set_id = s.id) AS items
         FROM milestone_config_sets s WHERE s.annexure_type_id = $1 ORDER BY s.name, s.version`,
        [a.id],
        tx,
      );
      await tx.query('DELETE FROM milestone_config_sets WHERE annexure_type_id = $1', [a.id]);
      await tx.query('DELETE FROM annexure_rows WHERE annexure_type_id = $1', [a.id]);
      await tx.query('DELETE FROM annexure_types WHERE id = $1', [a.id]);
      await audit(tx, by(c), { action: 'annexure.delete', entity: 'annexure_type', recordId: a.id, before: { ...before, payment_terms: terms } });
    });
    ok(c.res, null, 'Annexure deleted');
  },
);

/* ── The table of an Annexure and the payment terms of its rows (OPEN_QUESTIONS Q-80) ─────────────────────────────── */
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: env.UPLOAD_MAX_MB * 1024 * 1024, files: 1, fields: 2 } });

annexuresApi.get(
  '/annexure-types/:id/rows',
  {
    auth: 'user',
    can: ['annexure_config.view', 'batches.view', 'financial_config.view', 'milestone_config.view'],
    summary: 'The table of an Annexure as its Word file has it (table: null while none was uploaded), each row with the payment terms of its own in use',
    params: idParams,
    notFound: 'Annexure type not found',
  },
  async (c) => ok(c.res, await annexureRowsService.get(c.params.id)),
);

annexuresApi.post(
  '/annexure-types/:id/table',
  {
    auth: 'user',
    can: 'annexure_config.configure',
    summary: 'Takes the table of the Annexure from its Word file, in place of the one before. A row with the same number and programme keeps its payment terms; gone: the rows with payment terms that are not in this file',
    params: idParams,
    notFound: 'Annexure type not found',
    multipart: { receive: upload.single('file'), description: 'Field: `file` (the Annexure as .docx)' },
  },
  async (c) => {
    if (!c.req.file) throw AppError.validation([{ field: 'file', message: 'Choose the Word file of the Annexure' }]);
    const r = await annexureRowsService.upload(by(c), c.params.id, c.req.file);
    const n = r.rows.filter((x) => x.kind === 'COURSE').length;
    ok(c.res, r, `The Annexure table is taken over: ${n} ${n === 1 ? 'row' : 'rows'}.`);
  },
);

annexuresApi.put(
  '/annexure-rows/:id/rates',
  {
    auth: 'user',
    can: 'annexure_config.configure',
    summary: 'Corrects the rates of one row of the Annexure table (column: its place in the table, from 0; only columns marked rate), kept in the audit log with the old and new value. They are shown only: no fee, batch or invoice changes. A file uploaded later brings its own again',
    params: idParams,
    notFound: 'This row is not in the Annexure any more',
    body: z
      .object({
        rates: z
          .array(
            z
              .object({
                column: z.number().int().min(0).max(100),
                /* An amount, also with Indian commas, or words such as Not Quoted. */
                value: text('Rate', 1, 50).refine((v) => /^(\d[\d,]*(\.\d{1,2})?|\D+)$/.test(v), 'Enter an amount such as 1,40,000.00, or words such as Not Quoted'),
              })
              .strict(),
          )
          .min(1)
          .max(20),
      })
      .strict(),
  },
  async (c) => {
    const r = await annexureRowsService.saveRates(by(c), c.params.id, c.body.rates);
    ok(c.res, r, `Rate of Sr. No. ${r.sr_no} saved.`);
  },
);

annexuresApi.put(
  '/annexure-rows/:id/payment-terms',
  {
    auth: 'user',
    can: 'milestone_config.activate',
    summary: 'Sets the payment terms of one row (any conditions, together 100%), in use at once for batches configured from now on; needs milestone_config.configure too. Batches already configured keep theirs',
    params: idParams,
    notFound: 'This row is not in the Annexure any more',
    body: z.object({ items: z.array(item).min(1, 'Add at least one payment').max(20) }).strict(),
  },
  async (c) => {
    if (!can(userOf(c.res), 'milestone_config.configure')) throw AppError.forbidden();
    const r = await annexureRowsService.saveTerms(by(c), c.params.id, c.body.items as MilestoneTerms[]);
    await followUp(by(c));
    ok(c.res, r, `Payment terms of Sr. No. ${r.sr_no} saved.`);
  },
);

annexuresApi.delete(
  '/annexure-rows/:id/payment-terms',
  {
    auth: 'user',
    can: 'milestone_config.activate',
    summary: 'Takes a row back to the payment terms of the whole Annexure; needs milestone_config.configure too',
    params: idParams,
    notFound: 'This row is not in the Annexure any more',
  },
  async (c) => {
    if (!can(userOf(c.res), 'milestone_config.configure')) throw AppError.forbidden();
    const r = await annexureRowsService.removeTerms(by(c), c.params.id);
    ok(c.res, r, `Sr. No. ${r.sr_no} follows the payment terms of the whole Annexure again.`);
  },
);
