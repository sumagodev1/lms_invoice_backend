import { json, one, rows, transaction, type Db } from '../../db/database';
import { workflowOf } from '../../domain/invoicing';
import type { AnnexureRules, AnnexureSource } from '../../domain/invoicing/rules';
import { STANDARD_RULES } from '../../domain/invoicing/standard';
import type { MilestoneTerms } from '../../domain/milestones/types';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { audit } from '../../lib/audit';
import { dec, sum } from '../../lib/money';
import { assertRange, dayBefore, overlapError, overlaps } from './common';

/*
 * Milestone configuration (PRD §6.4, §6.5). A set belongs to one Annexure type (optionally narrowed to a program or a course)
 * and has versions with effective dates. A Draft can be edited; an Active or Inactive set never changes (a change is a new
 * version), except that activating a newer version may close an older one's effective-to date, recorded in the audit log.
 * Batches keep the copy taken into their snapshot, so nothing here changes an existing batch.
 */
export interface SetInput {
  annexure_type_id: string;
  program_id?: string | null;
  course_id?: string | null;
  name: string;
  effective_from: string;
  effective_to?: string | null;
  notes?: string | null;
  items: MilestoneTerms[];
}

interface SetRow {
  id: string;
  annexure_type_id: string;
  annexure_code: string;
  annexure_name: string;
  workflow: string;
  annexure_rules: AnnexureRules;
  program_id: string | null;
  program_name: string | null;
  course_id: string | null;
  course_name: string | null;
  /* Payment terms of one row of the Annexure table (annexure-rows.service.ts), which only that changes. */
  annexure_row_id: string | null;
  name: string;
  version: number;
  effective_from: string;
  effective_to: string | null;
  status: 'DRAFT' | 'ACTIVE' | 'INACTIVE';
  activated_at: Date | null;
  notes: string | null;
  total_percentage: string;
  items: MilestoneTerms[];
  batches: number;
  created_at: Date;
  updated_at: Date;
}

const SELECT = `SELECT s.id, s.annexure_type_id, t.code AS annexure_code, t.name AS annexure_name, t.workflow, t.rules AS annexure_rules,
    s.program_id, p.name AS program_name, s.course_id, c.name AS course_name, s.annexure_row_id, s.name, s.version, s.effective_from, s.effective_to,
    s.status, s.activated_at, s.notes,
    coalesce((SELECT sum(i.percentage) FROM milestone_config_items i WHERE i.set_id = s.id), 0)::numeric(7,2)::text AS total_percentage,
    coalesce((SELECT json_agg(json_build_object(
        'sequence', i.sequence, 'code', i.code, 'name', i.name, 'description', i.description, 'percentage', i.percentage::text,
        'eligibility_type', i.eligibility_type, 'eligibility_condition', i.eligibility_condition, 'date_method', i.date_method,
        'date_value', i.date_value::text, 'fixed_date', i.fixed_date, 'required_verifications', i.required_verifications,
        'required_documents', i.required_documents, 'requires_approval', i.requires_approval,
        'placement_threshold', i.placement_threshold::text, 'not_payable_after_days', i.not_payable_after_days,
        'payment_terms_days', i.payment_terms_days) ORDER BY i.sequence)
      FROM milestone_config_items i WHERE i.set_id = s.id), '[]') AS items,
    (SELECT count(*) FROM batch_financial_snapshots b WHERE b.milestone_config_set_id = s.id)::int AS batches,
    s.created_at, s.updated_at
  FROM milestone_config_sets s
  JOIN annexure_types t ON t.id = s.annexure_type_id
  LEFT JOIN programs p ON p.id = s.program_id
  LEFT JOIN courses c ON c.id = s.course_id`;

/* The terms of one row may use every condition, in any order (Q-80): the rules of the Annexure are for its general terms. */
export const rowSource = (name: string): AnnexureSource => ({ workflow: 'STANDARD', name, rules: STANDARD_RULES });

/* Everything that stops a set from being activated (PRD §6.5 plus the Annexure service's own rules). */
export function setProblems(annexure: AnnexureSource, items: MilestoneTerms[]): string[] {
  const out: string[] = [];
  if (!items.length) out.push('Add at least one milestone');
  const seqs = items.map((i) => i.sequence);
  if (new Set(seqs).size !== seqs.length) out.push('Milestone sequences must be unique');
  const codes = items.map((i) => i.code);
  if (new Set(codes).size !== codes.length) out.push('Milestone codes must be unique');
  const total = sum(items.map((i) => i.percentage));
  if (!total.equals(100)) out.push(`The milestone percentages add up to ${total.toFixed(2)}%; they must total 100%`);
  for (const i of items) {
    if (!dec(i.percentage).gt(0)) out.push(`${i.code}: the percentage must be positive`);
    if (i.eligibility_type === 'PLACEMENT' && !i.placement_threshold) out.push(`${i.code}: set the placement threshold`);
  }
  out.push(...workflowOf(annexure).validateSet(items));
  return out;
}

/* Item-level checks that the database also enforces, answered as field errors. */
export function itemErrors(items: MilestoneTerms[]) {
  const errors: { field: string; message: string }[] = [];
  const first = Math.min(...items.map((i) => i.sequence));
  items.forEach((i, n) => {
    const f = (k: string) => `body.items.${n}.${k}`;
    if (i.date_method === 'DAYS_AFTER_PREVIOUS' && i.sequence === first) errors.push({ field: f('date_method'), message: 'There is no invoice before the first one' });
    if (i.date_method === 'DAYS_AFTER_PREVIOUS' && i.date_value !== null && dec(i.date_value).lt(0)) errors.push({ field: f('date_value'), message: 'The days after the invoice before cannot be negative' });
    if (['PERCENT_OF_DURATION', 'DAYS_FROM_START', 'DAYS_FROM_END', 'DAYS_AFTER_PREVIOUS'].includes(i.date_method) && i.date_value === null)
      errors.push({ field: f('date_value'), message: 'This date method needs a value' });
    if (i.date_method === 'PERCENT_OF_DURATION' && i.date_value !== null && !(dec(i.date_value).gt(0) && dec(i.date_value).lte(100)))
      errors.push({ field: f('date_value'), message: 'A % of the duration must be more than 0 and at most 100' });
    if (i.date_method === 'FIXED_DATE' && !i.fixed_date) errors.push({ field: f('fixed_date'), message: 'Give the fixed date' });
    if (i.eligibility_type === 'PLACEMENT' && !i.placement_threshold)
      errors.push({ field: f('placement_threshold'), message: 'A placement milestone needs a threshold' });
  });
  const seqs = items.map((i) => i.sequence);
  if (new Set(seqs).size !== seqs.length) errors.push({ field: 'body.items', message: 'Milestone sequences must be unique' });
  const codes = items.map((i) => i.code);
  if (new Set(codes).size !== codes.length) errors.push({ field: 'body.items', message: 'Milestone codes must be unique' });
  if (errors.length) throw AppError.validation(errors);
}

export async function getSet(id: string, db?: Db): Promise<SetRow & { problems: string[] }> {
  const s = await one<SetRow>(`${SELECT} WHERE s.id = $1`, [id], db);
  if (!s) throw AppError.notFound('Milestone configuration not found');
  return { ...s, problems: setProblems(s.annexure_row_id ? rowSource(s.annexure_name) : { workflow: s.workflow, name: s.annexure_name, rules: s.annexure_rules }, s.items) };
}

async function scope(db: Db, body: Pick<SetInput, 'annexure_type_id' | 'program_id' | 'course_id'>) {
  const t = await one<{ is_active: boolean }>('SELECT is_active FROM annexure_types WHERE id = $1', [body.annexure_type_id], db);
  if (!t) throw AppError.validation([{ field: 'body.annexure_type_id', message: 'Choose an Annexure type' }]);
  let programId = body.program_id ?? null;
  if (body.course_id) {
    const c = await one<{ program_id: string }>('SELECT program_id FROM courses WHERE id = $1 AND deleted_at IS NULL', [body.course_id], db);
    if (!c) throw AppError.validation([{ field: 'body.course_id', message: 'Choose an existing course' }]);
    if (programId && programId !== c.program_id)
      throw AppError.validation([{ field: 'body.course_id', message: 'The course is not of the chosen program' }]);
    programId = c.program_id;
  } else if (programId) {
    const p = await one('SELECT 1 FROM programs WHERE id = $1 AND deleted_at IS NULL', [programId], db);
    if (!p) throw AppError.validation([{ field: 'body.program_id', message: 'Choose an existing program' }]);
  }
  return { programId, courseId: body.course_id ?? null };
}

/* The column needs at least 3 characters. */
const conditionOf = (i: MilestoneTerms) => {
  const given = i.eligibility_condition?.trim() || i.name;
  return given.length < 3 ? `Milestone ${given}` : given;
};

export async function writeItems(db: Db, setId: string, items: MilestoneTerms[]) {
  await db.query('DELETE FROM milestone_config_items WHERE set_id = $1', [setId]);
  for (const i of items)
    await db.query(
      `INSERT INTO milestone_config_items (set_id, sequence, code, name, description, percentage, eligibility_type, eligibility_condition,
         date_method, date_value, fixed_date, required_verifications, required_documents, requires_approval, placement_threshold,
         not_payable_after_days, payment_terms_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17)`,
      [
        setId, i.sequence, i.code, i.name, i.description, i.percentage, i.eligibility_type, conditionOf(i), i.date_method,
        i.date_value, i.fixed_date, json(i.required_verifications), json(i.required_documents), i.requires_approval,
        i.placement_threshold, i.not_payable_after_days, i.payment_terms_days,
      ],
    );
}

/* The Annexure is locked first, as when activating: versions made at the same moment get their numbers one after the other. */
async function nextVersion(db: Db, annexureId: string, programId: string | null, courseId: string | null): Promise<number> {
  await db.query('SELECT 1 FROM annexure_types WHERE id = $1 FOR NO KEY UPDATE', [annexureId]);
  return (await one<{ next: number }>(`SELECT coalesce(max(version), 0) + 1 AS next FROM milestone_config_sets WHERE ${scopeSql}`, [annexureId, programId, courseId], db))!.next;
}

const lockDraft = async (db: Db, id: string) => {
  const s = await one<{ status: string }>('SELECT status FROM milestone_config_sets WHERE id = $1 FOR UPDATE', [id], db);
  if (!s) throw AppError.notFound('Milestone configuration not found');
  if (s.status !== 'DRAFT') throw AppError.state('Only a draft can be changed. Create a new version instead.');
};

const notOfRow = (s: SetRow) => {
  if (s.annexure_row_id) throw AppError.state('These are the payment terms of one row of the Annexure: change them in its table.');
};
const scopeSql = `annexure_type_id = $1 AND annexure_row_id IS NULL AND coalesce(program_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
  AND coalesce(course_id, '00000000-0000-0000-0000-000000000000'::uuid) = coalesce($3::uuid, '00000000-0000-0000-0000-000000000000'::uuid)`;

export interface ScheduleItem {
  sequence: number;
  date_method: MilestoneTerms['date_method'];
  date_value: string | null;
  fixed_date: string | null;
}
const datesOf = ({ sequence, code, date_method, date_value, fixed_date }: MilestoneTerms) => ({ sequence, code, date_method, date_value, fixed_date });

async function activateIn(tx: Db, who: By, id: string, supersede: boolean) {
  await lockDraft(tx, id);
  /* Locked: two versions activated at the same moment are checked against each other, and against the Annexure's rules as they are. */
  await tx.query('SELECT 1 FROM annexure_types WHERE id = (SELECT annexure_type_id FROM milestone_config_sets WHERE id = $1) FOR UPDATE', [id]);
  const set = await getSet(id, tx);
  if (set.problems.length) throw AppError.validation(set.problems.map((message) => ({ message })), 'This configuration cannot be activated yet');
  const others = await rows<{ id: string; version: number; effective_from: string; effective_to: string | null }>(
    `SELECT id, version, effective_from, effective_to FROM milestone_config_sets WHERE ${scopeSql} AND status = 'ACTIVE' AND id <> $4 FOR UPDATE`,
    [set.annexure_type_id, set.program_id, set.course_id, id],
    tx,
  );
  const clashing = others.filter((o) => overlaps({ from: o.effective_from, to: o.effective_to }, { from: set.effective_from, to: set.effective_to }));
  for (const o of clashing) {
    if (!supersede || o.effective_from >= set.effective_from)
      throw overlapError(o, set.effective_from);
    const closeOn = dayBefore(set.effective_from);
    await tx.query('UPDATE milestone_config_sets SET effective_to = $2, updated_at = now(), updated_by = $3 WHERE id = $1', [o.id, closeOn, who.id]);
    await audit(tx, who, {
      action: 'milestone_config.superseded',
      entity: 'milestone_config',
      recordId: o.id,
      before: { effective_to: o.effective_to },
      after: { effective_to: closeOn, superseded_by: id },
    });
  }
  await tx.query(
    "UPDATE milestone_config_sets SET status = 'ACTIVE', activated_at = now(), activated_by = $2, updated_at = now(), updated_by = $2 WHERE id = $1",
    [id, who.id],
  );
  await audit(tx, who, { action: 'milestone_config.activate', entity: 'milestone_config', recordId: id, before: { status: 'DRAFT' }, after: { status: 'ACTIVE' } });
  return getSet(id, tx);
}

async function newVersionIn(tx: Db, who: By, id: string) {
  const s = await getSet(id, tx);
  notOfRow(s);
  const version = await nextVersion(tx, s.annexure_type_id, s.program_id, s.course_id);
  const r = (await one<{ id: string }>(
    `INSERT INTO milestone_config_sets (annexure_type_id, program_id, course_id, name, version, effective_from, effective_to, notes, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING id`,
    [s.annexure_type_id, s.program_id, s.course_id, s.name, version, s.effective_from, s.effective_to, s.notes, who.id],
    tx,
  ))!;
  await writeItems(tx, r.id, s.items);
  await audit(tx, who, { action: 'milestone_config.new_version', entity: 'milestone_config', recordId: r.id, after: { copied_from: id, version } });
  return getSet(r.id, tx);
}

/* The payment terms of an Annexure for all its courses (the newest active version) as a first draft of another Annexure. */
export async function copyTerms(tx: Db, who: By, fromAnnexure: string, toAnnexure: string, name: string): Promise<string | null> {
  const from = await one<{ id: string }>(
    `SELECT id FROM milestone_config_sets WHERE annexure_type_id = $1 AND program_id IS NULL AND course_id IS NULL AND annexure_row_id IS NULL AND status = 'ACTIVE'
     ORDER BY version DESC LIMIT 1`,
    [fromAnnexure],
    tx,
  );
  if (!from) return null;
  const s = await getSet(from.id, tx);
  const r = (await one<{ id: string }>(
    `INSERT INTO milestone_config_sets (annexure_type_id, name, version, effective_from, notes, created_by, updated_by)
     VALUES ($1, $2, 1, $3, $4, $5, $5) RETURNING id`,
    [toAnnexure, `${name}: payment terms`, s.effective_from, `Copied from ${s.name}, version ${s.version}.`, who.id],
    tx,
  ))!;
  await writeItems(tx, r.id, s.items);
  await audit(tx, who, { action: 'milestone_config.create', entity: 'milestone_config', recordId: r.id, after: { copied_from: from.id, annexure_type_id: toAnnexure } });
  return r.id;
}

export const milestoneConfigService = {
  list(q: { annexure_type_id?: string; status?: string; course_id?: string; program_id?: string }) {
    const where: string[] = ['s.annexure_row_id IS NULL'];
    const params: unknown[] = [];
    for (const [col, v] of [['s.annexure_type_id', q.annexure_type_id], ['s.status', q.status], ['s.course_id', q.course_id], ['s.program_id', q.program_id]] as const)
      if (v) {
        params.push(v);
        where.push(`${col} = $${params.length}`);
      }
    return rows<SetRow>(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY t.code, s.status, s.version DESC`, params);
  },

  get: (id: string) => getSet(id),

  create(who: By, body: SetInput) {
    assertRange(body.effective_from, body.effective_to);
    itemErrors(body.items);
    return transaction(async (tx) => {
      const { programId, courseId } = await scope(tx, body);
      const version = await nextVersion(tx, body.annexure_type_id, programId, courseId);
      const r = (await one<{ id: string }>(
        `INSERT INTO milestone_config_sets (annexure_type_id, program_id, course_id, name, version, effective_from, effective_to, notes, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9) RETURNING id`,
        [body.annexure_type_id, programId, courseId, body.name, version, body.effective_from, body.effective_to ?? null, body.notes ?? null, who.id],
        tx,
      ))!;
      await writeItems(tx, r.id, body.items);
      const set = await getSet(r.id, tx);
      await audit(tx, who, { action: 'milestone_config.create', entity: 'milestone_config', recordId: r.id, after: set });
      return set;
    });
  },

  update(who: By, id: string, body: Omit<SetInput, 'annexure_type_id' | 'program_id' | 'course_id'>) {
    assertRange(body.effective_from, body.effective_to);
    itemErrors(body.items);
    return transaction(async (tx) => {
      await lockDraft(tx, id);
      const before = await getSet(id, tx);
      await tx.query(
        'UPDATE milestone_config_sets SET name = $2, effective_from = $3, effective_to = $4, notes = $5, updated_at = now(), updated_by = $6 WHERE id = $1',
        [id, body.name, body.effective_from, body.effective_to ?? null, body.notes === undefined ? before.notes : body.notes, who.id],
      );
      await writeItems(tx, id, body.items);
      const after = await getSet(id, tx);
      await audit(tx, who, { action: 'milestone_config.update', entity: 'milestone_config', recordId: id, before, after });
      return after;
    });
  },

  activate: (who: By, id: string, supersede: boolean) => transaction((tx) => activateIn(tx, who, id, supersede)),

  deactivate(who: By, id: string, reason: string) {
    return transaction(async (tx) => {
      const s = await one<{ status: string }>('SELECT status FROM milestone_config_sets WHERE id = $1 FOR UPDATE', [id], tx);
      if (!s) throw AppError.notFound('Milestone configuration not found');
      notOfRow(await getSet(id, tx));
      if (s.status !== 'ACTIVE') throw AppError.state('Only an active configuration can be deactivated.');
      await tx.query("UPDATE milestone_config_sets SET status = 'INACTIVE', updated_at = now(), updated_by = $2 WHERE id = $1", [id, who.id]);
      await audit(tx, who, { action: 'milestone_config.deactivate', entity: 'milestone_config', recordId: id, reason, before: { status: 'ACTIVE' }, after: { status: 'INACTIVE' } });
      return getSet(id, tx);
    });
  },

  newVersion: (who: By, id: string) => transaction((tx) => newVersionIn(tx, who, id)),

  /*
   * The invoice schedule of a set changed in one step: a new version with the same milestones and the new dates, in force from
   * the given day. The version before ends the day before; one that would only have started on or after that day is replaced.
   */
  schedule(who: By, id: string, body: { effective_from: string; items: ScheduleItem[] }) {
    return transaction(async (tx) => {
      /* The Annexure first, as everywhere: two changes of the same schedule come one after the other. */
      await tx.query('SELECT 1 FROM annexure_types WHERE id = (SELECT annexure_type_id FROM milestone_config_sets WHERE id = $1) FOR UPDATE', [id]);
      const s = await getSet(id, tx);
      if (s.status !== 'ACTIVE') throw AppError.state('Only the schedule of an active configuration can be changed here. Change a draft on its own page.');
      assertRange(body.effective_from, s.effective_to);
      /* A course fee may name one version: its batches would find no milestones after this, so that is settled first. */
      const named = await rows<{ course: string }>(
        `SELECT c.name AS course FROM course_financial_configs f JOIN courses c ON c.id = f.course_id
         WHERE f.milestone_config_set_id = $1 AND f.status = 'ACTIVE' ORDER BY c.name`,
        [id],
        tx,
      );
      if (named.length)
        throw AppError.state(`The course fee of ${named.map((n) => n.course).join(', ')} names exactly this version. Activate a fee without it under Course Fees and GST first; then the schedule can be changed.`);
      const given = new Map(body.items.map((i) => [i.sequence, i]));
      if (given.size !== s.items.length || !s.items.every((i) => given.has(i.sequence)))
        throw AppError.validation([{ field: 'body.items', message: 'Give the date of every milestone of this configuration, once' }]);
      const items = s.items.map((i) => ({ ...i, ...given.get(i.sequence)! }));
      itemErrors(items);
      const next = await newVersionIn(tx, who, id);
      await tx.query('UPDATE milestone_config_sets SET effective_from = $2 WHERE id = $1', [next.id, body.effective_from]);
      await writeItems(tx, next.id, items);
      if (s.effective_from >= body.effective_from) {
        await tx.query("UPDATE milestone_config_sets SET status = 'INACTIVE', updated_at = now(), updated_by = $2 WHERE id = $1", [id, who.id]);
        await audit(tx, who, {
          action: 'milestone_config.deactivate', entity: 'milestone_config', recordId: id, reason: `Replaced by version ${next.version}`,
          before: { status: 'ACTIVE' }, after: { status: 'INACTIVE', replaced_by: next.id },
        });
      }
      await audit(tx, who, { action: 'milestone_config.schedule', entity: 'milestone_config', recordId: next.id, before: { version: s.version, items: s.items.map(datesOf) }, after: { version: next.version, effective_from: body.effective_from, items: items.map(datesOf) } });
      return activateIn(tx, who, next.id, true);
    });
  },

  remove(who: By, id: string) {
    return transaction(async (tx) => {
      await lockDraft(tx, id);
      const s = await getSet(id, tx);
      const pinned = await one('SELECT 1 FROM course_financial_configs WHERE milestone_config_set_id = $1', [id], tx);
      if (pinned) throw AppError.state('A financial configuration uses this draft.');
      await tx.query('DELETE FROM milestone_config_sets WHERE id = $1', [id]);
      await audit(tx, who, { action: 'milestone_config.delete_draft', entity: 'milestone_config', recordId: id, before: s });
    });
  },
};
