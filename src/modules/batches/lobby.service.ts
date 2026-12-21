import { database, one, rows, transaction } from '../../db/database';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { clientOrderSql, orderFallbacks, pickOrder, type OrderFrom } from './engagement';
import { violated } from '../../http/middleware';
import { pageMeta } from '../../http/respond';
import { audit } from '../../lib/audit';
import { getSettings } from '../settings/settings';
import { needsOf, WAITING_COLUMNS, type Need, type WaitingBatch } from './start';

/*
 * The started courses. Those that wait: they came from the other system, or are approved, and their milestones have not started
 * because something is still missing (modules/batches/start.ts). It only shows and answers what is missing; the batches go on by
 * themselves. And those from the other system whose invoicing is already configured: they are read only here, and change only
 * through POST /batches/:id/revise-terms (OPEN_QUESTIONS Q-58).
 */
interface LobbyRow extends WaitingBatch {
  external_id: string | null;
  external_code: string | null;
  centre_code: string | null;
  centre_name: string | null;
  district_name: string | null;
  external_started_at: Date | null;
  external_ended_at: Date | null;
  program_name: string | null;
  course_name: string | null;
  annexure_name: string | null;
  created_at: Date;
  state: 'WAITING' | 'CONFIGURED';
  /* The first start date of the waiting batches of its course: from when a fee is needed. */
  waiting_from: string | null;
  /* Its own engagement order, and the one of its client (else the default client) that is printed without it. */
  engagement_order: string | null;
  client_engagement_order: string | null;
  /* What the Configure form fills in when the batch has none: the client's, else the last one entered on a batch, else on a client. */
  suggested_engagement_order: string | null;
  suggested_from: OrderFrom | null;
  /* Q-65: each started batch is configured on its own (setting configure_each_batch); false = by its course. */
  each_batch: boolean;
  /* What its invoicing follows, once configured. */
  configured: {
    revision: number;
    at: string;
    by: string | null;
    annexure_name: string;
    fee_per_student: string;
    fee_includes_gst: boolean;
    pricing_method: string;
    billing_units: string | null;
    tax_treatment: string;
    gst_rate: string;
    milestones: { code: string; percentage: string; status: string; invoiced: boolean }[];
  } | null;
  needs: Need[];
  /* Courses of the same program that could be the one it is called there: same name or code. */
  suggestions: { id: string; name: string; code: string | null; category: string | null }[];
}

const hasTerms = (b: string) => `EXISTS (SELECT 1 FROM batch_financial_snapshots x WHERE x.batch_id = ${b}.id)`;
const WAITING = (b: string) => `(${b}.deleted_at IS NULL AND ((${b}.status = 'DRAFT' AND ${b}.source = 'API') OR (${b}.status = 'APPROVED' AND NOT ${hasTerms(b)})))`;
const CONFIGURED = (b: string) => `(${b}.deleted_at IS NULL AND ${b}.status = 'APPROVED' AND ${b}.source = 'API' AND ${hasTerms(b)})`;

const FROM = `FROM batches b LEFT JOIN programs p ON p.id = b.program_id LEFT JOIN courses c ON c.id = b.course_id
  LEFT JOIN annexure_types t ON t.id = b.annexure_type_id LEFT JOIN centres ce ON ce.id = b.centre_id
  LEFT JOIN LATERAL (SELECT s.revision, s.terms, s.created_at, s.created_by FROM batch_financial_snapshots s WHERE s.batch_id = b.id ORDER BY s.revision DESC LIMIT 1) s ON true
  LEFT JOIN users su ON su.id = s.created_by`;
const TERMS = `CASE WHEN s.revision IS NOT NULL THEN json_build_object('revision', s.revision, 'at', s.created_at, 'by', su.name, 'annexure_name', t.name,
    'fee_per_student', s.terms#>>'{financial,fee_per_student}', 'fee_includes_gst', s.terms#>'{financial,fee_includes_gst}', 'pricing_method', s.terms#>>'{financial,pricing_method}',
    'billing_units', s.terms#>>'{financial,billing_units}', 'tax_treatment', s.terms#>>'{financial,tax_treatment}', 'gst_rate', s.terms#>>'{financial,gst_rate}',
    'milestones', (SELECT coalesce(json_agg(json_build_object('code', m.code, 'percentage', m.percentage::text, 'status', m.status,
        'invoiced', EXISTS (SELECT 1 FROM invoices i WHERE i.milestone_id = m.id AND i.status = 'ISSUED')) ORDER BY m.sequence), '[]') FROM batch_milestones m WHERE m.batch_id = b.id)) END`;

export interface LobbyQuery {
  page: number;
  limit: number;
  state?: 'WAITING' | 'CONFIGURED';
  search?: string;
  centre_id?: string;
}

const suggest = (b: WaitingBatch) =>
  rows<LobbyRow['suggestions'][number]>(
    `SELECT id, name, code, category FROM courses
     WHERE deleted_at IS NULL AND is_active AND ($1::uuid IS NULL OR program_id = $1) AND (lower(name) = lower($2) OR lower(code) = lower($3))
     ORDER BY created_at LIMIT 5`,
    [b.program_id, b.external_course?.name ?? '', b.external_course?.code ?? ''],
  );

export const lobbyService = {
  /* Those that wait come first, the one that started first on top; then the configured ones, the latest on top. */
  async list(q: LobbyQuery) {
    const params: unknown[] = [];
    const where = [q.state === 'WAITING' ? WAITING('b') : q.state === 'CONFIGURED' ? CONFIGURED('b') : `(${WAITING('b')} OR ${CONFIGURED('b')})`];
    if (q.search) {
      params.push(`%${q.search.toLowerCase()}%`);
      where.push(`concat_ws(' ', lower(b.name), lower(b.external_code), lower(c.name), lower(b.external_course->>'name'), lower(ce.name)) LIKE $${params.length}`);
    }
    if (q.centre_id) {
      params.push(q.centre_id);
      where.push(`b.centre_id = $${params.length}`);
    }
    const from = `${FROM} WHERE ${where.join(' AND ')}`;
    const total = (await one<{ n: number }>(`SELECT count(*)::int AS n ${from}`, params))!.n;
    const list = await rows<Omit<LobbyRow, 'needs' | 'suggestions' | 'suggested_engagement_order' | 'suggested_from' | 'each_batch'>>(
      `SELECT ${WAITING_COLUMNS}, b.external_id, b.external_code, ce.code AS centre_code, ce.name AS centre_name, ce.district_name, b.external_started_at, b.external_ended_at,
              p.name AS program_name, c.name AS course_name, t.name AS annexure_name, b.created_at,
              CASE WHEN s.revision IS NULL THEN 'WAITING' ELSE 'CONFIGURED' END AS state, ${TERMS} AS configured,
              (SELECT min(w.start_date) FROM batches w WHERE w.course_id = b.course_id AND ${WAITING('w')}) AS waiting_from,
              b.engagement_order,
              ${clientOrderSql('b')} AS client_engagement_order
       ${from}
       ORDER BY s.revision IS NOT NULL, CASE WHEN s.revision IS NULL THEN b.start_date END NULLS LAST, b.start_date DESC, b.created_at, b.id
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, q.limit, (q.page - 1) * q.limit],
    );
    const data: LobbyRow[] = [];
    const fallbacks = await orderFallbacks(database());
    const each_batch = (await getSettings()).configure_each_batch;
    for (const row of list) {
      const s = pickOrder(row.client_engagement_order, fallbacks);
      const b = { ...row, suggested_engagement_order: s.order, suggested_from: s.from, each_batch };
      data.push(b.state === 'CONFIGURED' ? { ...b, needs: [], suggestions: [] } : { ...b, needs: await needsOf(database(), b), suggestions: b.course_id ? [] : await suggest(b) });
    }
    return { data, meta: pageMeta(q.page, q.limit, total) };
  },

  count: async () =>
    (await one<{ waiting: number; configured: number }>(
      `SELECT count(*) FILTER (WHERE ${WAITING('b')})::int AS waiting, count(*) FILTER (WHERE ${CONFIGURED('b')})::int AS configured FROM batches b`,
    ))!,

  /*
   * Says which course of here a course of the other system is, once and for all its batches: one that exists, or a new one named
   * as given. Batches of it that waited for that take the course.
   */
  async confirmCourse(who: By, id: string, body: { course_id?: string; new_course?: { name: string; category?: string | null } }) {
    try {
      return await transaction(async (tx) => {
        const b = await one<WaitingBatch>(`SELECT ${WAITING_COLUMNS} FROM batches b WHERE b.id = $1 AND b.deleted_at IS NULL FOR UPDATE`, [id], tx);
        if (!b) throw AppError.notFound('Batch not found');
        if (b.status !== 'DRAFT' || b.course_id) throw AppError.state('The course of this batch is already known.');
        let course: { id: string; name: string; program_id: string };
        if (body.course_id) {
          const c = await one<{ id: string; name: string; program_id: string; is_active: boolean }>(
            'SELECT id, name, program_id, is_active FROM courses WHERE id = $1 AND deleted_at IS NULL FOR SHARE',
            [body.course_id],
            tx,
          );
          const wrong = (message: string) => AppError.validation([{ field: 'body.course_id', message }]);
          if (!c) throw wrong('Choose an existing course');
          if (!c.is_active) throw wrong('This course is switched off');
          if (b.program_id && c.program_id !== b.program_id) throw wrong('The course is not of the program of this batch');
          course = c;
        } else {
          const n = body.new_course!;
          if (!b.program_id) throw AppError.state('The program of this batch is not known. Enter it on the batch first.');
          const c = (await one<{ id: string }>(
            `INSERT INTO courses (program_id, name, category, source, created_by, updated_by) VALUES ($1, $2, $3, 'API', $4, $4) RETURNING id`,
            [b.program_id, n.name, n.category ?? null, who.id],
            tx,
          ))!;
          await audit(tx, who, { action: 'course.create', entity: 'course', recordId: c.id, after: { program_id: b.program_id, ...n, source: 'API' } });
          course = { id: c.id, name: n.name, program_id: b.program_id };
        }
        const there = b.external_course;
        if (there?.id) {
          await tx.query(
            `INSERT INTO course_links (external_id, external_name, course_id, created_by) VALUES ($1, $2, $3, $4)
             ON CONFLICT (external_id) DO UPDATE SET external_name = EXCLUDED.external_name, course_id = EXCLUDED.course_id, created_at = now(), created_by = EXCLUDED.created_by`,
            [there.id, there.name, course.id, who.id],
          );
          await audit(tx, who, { action: 'course.link', entity: 'course', recordId: course.id, after: { external_course: there } });
        }
        const taken = await rows<{ id: string }>(
          `UPDATE batches SET course_id = $2, program_id = $3, field_sources = field_sources || '{"course_id": "API", "program_id": "API"}'::jsonb,
             updated_at = now(), updated_by = $4
           WHERE course_id IS NULL AND status = 'DRAFT' AND deleted_at IS NULL
             AND (id = $1 OR ($5::text IS NOT NULL AND external_course->>'id' = $5)) RETURNING id`,
          [id, course.id, course.program_id, who.id, there?.id ?? null],
          tx,
        );
        for (const t of taken)
          await audit(tx, who, {
            action: 'batch.update', entity: 'batch', recordId: t.id, before: { course_id: null }, after: { course_id: course.id }, reason: 'Course confirmed in the lobby',
          });
        return { course_id: course.id, course_name: course.name, batches: taken.length };
      });
    } catch (err) {
      const c = violated(err);
      if (c === 'uq_courses_name') throw AppError.duplicate('A course with this name and category already exists. Choose it, or give the new one a category.');
      if (c === 'uq_batches_name') throw AppError.duplicate('This course already has a batch with the same name.');
      throw err;
    }
  },

  /*
   * Q-65: a person configures this started batch: its Annexure, fee and engagement order (saved before) are confirmed for it
   * alone. It then goes on by itself like any other (modules/batches/start.ts); the batches of its course wait for their own.
   */
  async configure(who: By, id: string) {
    return transaction(async (tx) => {
      const b = await one<{ name: string | null; status: string; source: string; configured_at: Date | null }>(
        'SELECT name, status, source, configured_at FROM batches WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id],
        tx,
      );
      if (!b) throw AppError.notFound('Batch not found');
      if (b.status !== 'DRAFT' || b.source !== 'API') throw AppError.state('Only a started batch that waits for its approval is configured here.');
      if (!b.configured_at) {
        await tx.query('UPDATE batches SET configured_at = now(), configured_by = $2, updated_at = now(), updated_by = $2 WHERE id = $1', [id, who.id]);
        await audit(tx, who, { action: 'batch.configure', entity: 'batch', recordId: id, before: { configured_at: null }, after: { configured: true }, reason: 'Configured in Started Courses' });
      }
      return { name: b.name };
    });
  },

  /* Where a batch stands after it was configured: started, or what it still waits for. */
  async standing(id: string): Promise<{ started: boolean; needs: Need[]; status: string }> {
    const b = (await one<WaitingBatch & { started: boolean }>(`SELECT ${WAITING_COLUMNS}, ${hasTerms('b')} AS started FROM batches b WHERE b.id = $1`, [id]))!;
    return { started: b.started, status: b.status, needs: b.started ? [] : await needsOf(database(), b) };
  },
};
