import { json, one, rows, transaction, type Db } from '../../db/database';
import type { MilestoneTerms } from '../../domain/milestones/types';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { audit } from '../../lib/audit';
import { today } from '../../lib/dates';
import { readAnnexureTable } from '../../word/annexure-table';
import { itemErrors, setProblems, rowSource, writeItems } from './milestones.service';

/*
 * The table of an Annexure as its Word file has it, and the payment terms of each of its rows (OPEN_QUESTIONS Q-80). The file is the
 * master: only the rates of a row can be corrected here (each change is logged), the rest by uploading it again. The terms of a row are milestone configurations of their own: what is
 * saved is in use at once for the batches configured from then on, and takes the place of the version before, which stays as history.
 * A batch that is configured keeps the terms it started with.
 */
interface RowTerms {
  set_id: string;
  version: number;
  activated_at: Date;
  activated_by: string | null;
  items: MilestoneTerms[];
}
export interface AnnexureRow {
  id: string;
  kind: 'COURSE' | 'HEADING';
  sr_no: string | null;
  programme: string | null;
  duration: string | null;
  cells: string[];
  terms: RowTerms | null;
}

const ITEMS = `SELECT json_agg(json_build_object('sequence', i.sequence, 'code', i.code, 'name', i.name, 'percentage', i.percentage::text, 'eligibility_type', i.eligibility_type,
    'eligibility_condition', i.eligibility_condition, 'date_method', i.date_method, 'date_value', i.date_value::text, 'fixed_date', i.fixed_date,
    'placement_threshold', i.placement_threshold::text) ORDER BY i.sequence) FROM milestone_config_items i WHERE i.set_id = s.id`;
const SELECT = `SELECT r.id, r.kind, r.sr_no, r.programme, r.duration, r.cells,
    (SELECT json_build_object('set_id', s.id, 'version', s.version, 'activated_at', s.activated_at, 'activated_by', u.name, 'items', (${ITEMS}))
     FROM milestone_config_sets s LEFT JOIN users u ON u.id = s.activated_by WHERE s.annexure_row_id = r.id AND s.status = 'ACTIVE') AS terms
  FROM annexure_rows r`;

interface RowTable {
  file_name: string;
  uploaded_at: string;
  columns: { label: string; width: number }[];
}
/* The columns whose values can be corrected here: rates and amounts, by their heading. */
const isRate = (label: string) => /\b(rates?|gst|amount|fees?|price|cost|total)\b/i.test(label);
const keyOf = (r: { sr_no: string | null; programme: string | null }) => `${r.sr_no}|${r.programme?.toLowerCase()}`;
/* Each under its key; the second with the same number and programme is another one. */
function numbered<T extends { sr_no: string | null; programme: string | null }>(list: T[]): [string, T][] {
  const seen = new Map<string, number>();
  return list.map((r) => {
    const n = (seen.get(keyOf(r)) ?? 0) + 1;
    seen.set(keyOf(r), n);
    return [`${keyOf(r)}|${n}`, r];
  });
}

async function read(annexureId: string, db?: Db) {
  const a = await one<{ row_table: RowTable | null }>('SELECT row_table FROM annexure_types WHERE id = $1', [annexureId], db);
  if (!a) throw AppError.notFound('Annexure type not found');
  const list = a.row_table ? await rows<AnnexureRow>(`${SELECT} WHERE r.annexure_type_id = $1 AND r.removed_at IS NULL ORDER BY r.position`, [annexureId], db) : [];
  const table = a.row_table && { ...a.row_table, columns: a.row_table.columns.map((c) => ({ ...c, rate: isRate(c.label) })) };
  return { table, rows: list };
}

/* A row with its Annexure, locked: two changes of its terms come one after the other. */
async function lockRow(tx: Db, id: string) {
  const r = await one<{ id: string; sr_no: string; programme: string; annexure_type_id: string; annexure_name: string }>(
    `SELECT r.id, r.sr_no, r.programme, r.annexure_type_id, t.name AS annexure_name FROM annexure_rows r JOIN annexure_types t ON t.id = r.annexure_type_id
     WHERE r.id = $1 AND r.kind = 'COURSE' AND r.removed_at IS NULL FOR UPDATE OF r`,
    [id],
    tx,
  );
  if (!r) throw AppError.notFound('This row is not in the Annexure any more');
  return r;
}
const getRow = async (tx: Db, id: string) => (await one<AnnexureRow>(`${SELECT} WHERE r.id = $1`, [id], tx))!;
const short = (items: Pick<MilestoneTerms, 'code' | 'percentage' | 'name'>[] | undefined) => items?.map((i) => `${i.code} ${i.name} ${i.percentage}%`) ?? null;

/* The row chosen for a batch: one of its Annexure, as it is in the file now. */
export async function checkRow(db: Db, annexureId: string, rowId: string) {
  if (!(await one("SELECT 1 FROM annexure_rows WHERE id = $1 AND annexure_type_id = $2 AND kind = 'COURSE' AND removed_at IS NULL", [rowId, annexureId], db)))
    throw AppError.validation([{ field: 'body.annexure_row_id', message: 'Choose a row of this Annexure' }]);
}

export const annexureRowsService = {
  get: (annexureId: string) => read(annexureId),

  /* The table as the file has it. A row that was there before (same number and programme) keeps its payment terms. */
  async upload(who: By, annexureId: string, file: { originalname: string; buffer: Buffer }) {
    const t = await readAnnexureTable(file.buffer);
    /* Browsers send the name as UTF-8, which multer reads as Latin-1. */
    const name = Buffer.from(file.originalname, 'latin1').toString('utf8').slice(0, 200);
    return transaction(async (tx) => {
      if (!(await one('SELECT 1 FROM annexure_types WHERE id = $1 FOR UPDATE', [annexureId], tx))) throw AppError.notFound('Annexure type not found');
      const before = await read(annexureId, tx);
      const known = new Map(
        numbered(
          await rows<{ id: string; sr_no: string; programme: string }>(
            "SELECT id, sr_no, programme FROM annexure_rows WHERE annexure_type_id = $1 AND kind = 'COURSE' ORDER BY removed_at IS NOT NULL, position, created_at",
            [annexureId],
            tx,
          ),
        ),
      );
      const keys = new Map(numbered(t.rows.filter((r) => r.kind === 'COURSE')).map(([k, r]) => [r, k]));
      await tx.query("DELETE FROM annexure_rows WHERE annexure_type_id = $1 AND kind = 'HEADING'", [annexureId]);
      await tx.query('UPDATE annexure_rows SET removed_at = now(), updated_at = now(), updated_by = $2 WHERE annexure_type_id = $1 AND removed_at IS NULL', [annexureId, who.id]);
      for (const [n, r] of t.rows.entries()) {
        const same = known.get(keys.get(r) ?? '');
        if (same)
          await tx.query('UPDATE annexure_rows SET position = $2, programme = $3, duration = $4, cells = $5::jsonb, removed_at = NULL, updated_at = now(), updated_by = $6 WHERE id = $1', [
            same.id, n + 1, r.programme, r.duration, json(r.cells), who.id,
          ]);
        else
          await tx.query(
            'INSERT INTO annexure_rows (annexure_type_id, position, kind, sr_no, programme, duration, cells, created_by, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $8)',
            [annexureId, n + 1, r.kind, r.sr_no, r.programme, r.duration, json(r.cells), who.id],
          );
      }
      await tx.query('UPDATE annexure_types SET row_table = $2::jsonb, updated_at = now(), updated_by = $3 WHERE id = $1', [
        annexureId, json({ file_name: name, uploaded_at: new Date().toISOString(), columns: t.columns }), who.id,
      ]);
      const after = await read(annexureId, tx);
      const plain = (x: typeof after) => (x.table ? { file_name: x.table.file_name, columns: x.table.columns.map((c) => c.label), rows: x.rows.map((r) => r.cells) } : null);
      await audit(tx, who, { action: 'annexure.table_upload', entity: 'annexure_type', recordId: annexureId, before: { table: plain(before) }, after: { table: plain(after) } });
      const now = new Set(after.rows.map((r) => r.id));
      /* Said to the user: these had payment terms and are not in this file. */
      const gone = before.rows.filter((r) => r.terms && !now.has(r.id)).map((r) => `${r.sr_no}. ${r.programme}`);
      return { ...after, gone };
    });
  },

  /* Corrects the rates of a row as the table shows them. They are information: no fee and no invoice is calculated from them (Q-24). */
  saveRates(who: By, rowId: string, rates: { column: number; value: string }[]) {
    return transaction(async (tx) => {
      const r = await lockRow(tx, rowId);
      const { row_table: table } = (await one<{ row_table: RowTable }>('SELECT row_table FROM annexure_types WHERE id = $1', [r.annexure_type_id], tx))!;
      const { cells } = await getRow(tx, rowId);
      const next = [...cells];
      const before: Record<string, string> = {};
      const after: Record<string, string> = {};
      for (const [n, { column, value }] of rates.entries()) {
        const label = table.columns[column]?.label;
        if (label === undefined || !isRate(label)) throw AppError.validation([{ field: `body.rates.${n}.column`, message: 'Only the rates of a row can be edited' }]);
        if (next[column] === value) continue;
        before[label] = cells[column] ?? '';
        after[label] = value;
        next[column] = value;
      }
      if (!Object.keys(after).length) throw AppError.state('Nothing to change: the rate is the same as before.');
      await tx.query('UPDATE annexure_rows SET cells = $2::jsonb, updated_at = now(), updated_by = $3 WHERE id = $1', [rowId, json(next), who.id]);
      await audit(tx, who, { action: 'annexure_row.rate', entity: 'annexure_row', recordId: rowId, before, after: { annexure: r.annexure_name, sr_no: r.sr_no, programme: r.programme, ...after } });
      return getRow(tx, rowId);
    });
  },

  /* The payment terms of a row, in use at once. Any condition, and together 100%: what a row may have is not bound to the rules of the Annexure. */
  saveTerms(who: By, rowId: string, items: MilestoneTerms[]) {
    itemErrors(items);
    return transaction(async (tx) => {
      const r = await lockRow(tx, rowId);
      const problems = setProblems(rowSource(r.annexure_name), items);
      if (problems.length) throw AppError.validation(problems.map((message) => ({ message })), 'These payment terms cannot be saved yet');
      const before = await getRow(tx, rowId);
      const version = (await one<{ next: number }>('SELECT coalesce(max(version), 0) + 1 AS next FROM milestone_config_sets WHERE annexure_row_id = $1', [rowId], tx))!.next;
      await tx.query("UPDATE milestone_config_sets SET status = 'INACTIVE', updated_at = now(), updated_by = $2 WHERE annexure_row_id = $1 AND status = 'ACTIVE'", [rowId, who.id]);
      const s = (await one<{ id: string }>(
        `INSERT INTO milestone_config_sets (annexure_type_id, annexure_row_id, name, version, effective_from, status, activated_at, activated_by, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, 'ACTIVE', now(), $6, $6, $6) RETURNING id`,
        [r.annexure_type_id, rowId, `Sr. No. ${r.sr_no}, ${r.programme}`.slice(0, 150), version, today(), who.id],
        tx,
      ))!;
      await writeItems(tx, s.id, items);
      const after = await getRow(tx, rowId);
      await audit(tx, who, {
        action: 'annexure_row.payment_terms', entity: 'annexure_row', recordId: rowId,
        before: { version: before.terms?.version ?? null, payment_terms: short(before.terms?.items) },
        after: { annexure: r.annexure_name, sr_no: r.sr_no, programme: r.programme, version, payment_terms: short(after.terms!.items), items },
      });
      return after;
    });
  },

  /* Back to the payment terms of the whole Annexure. */
  removeTerms(who: By, rowId: string) {
    return transaction(async (tx) => {
      const r = await lockRow(tx, rowId);
      const before = await getRow(tx, rowId);
      if (!before.terms) throw AppError.state('This row has no payment terms of its own.');
      await tx.query("UPDATE milestone_config_sets SET status = 'INACTIVE', updated_at = now(), updated_by = $2 WHERE id = $1", [before.terms.set_id, who.id]);
      await audit(tx, who, {
        action: 'annexure_row.payment_terms_removed', entity: 'annexure_row', recordId: rowId,
        before: { version: before.terms.version, payment_terms: short(before.terms.items) },
        after: { annexure: r.annexure_name, sr_no: r.sr_no, programme: r.programme, payment_terms: null },
      });
      return getRow(tx, rowId);
    });
  },
};
