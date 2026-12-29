import Decimal from 'decimal.js';
import { database, json, one, rows, transaction } from '../../db/database';
import type { OwnFee } from '../../domain/milestones/engine';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { clientOrderSql, orderFallbacks, pickOrder, type OrderFrom } from './engagement';
import { violated } from '../../http/middleware';
import { pageMeta } from '../../http/respond';
import { audit } from '../../lib/audit';
import { checkFee, checkMilestoneSet, type FeeInput } from '../config/financial.service';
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
  /* What its invoicing follows, once configured. */
  configured: {
    revision: number;
    at: string;
    by: string | null;
    annexure_name: string;
    fee_per_student: string;
    /* The fee is of this batch alone, not of its course. */
    own_fee: boolean;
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
  LEFT JOIN users su ON su.id = s.created_by LEFT JOIN users cu ON cu.id = b.configured_by`;
/* by: the system starts a batch once a person has configured it (Q-65), so its first terms have no user: that person is named. */
const TERMS = `CASE WHEN s.revision IS NOT NULL THEN json_build_object('revision', s.revision, 'at', s.created_at, 'by', coalesce(su.name, cu.name), 'annexure_name', t.name,
    'own_fee', coalesce((s.terms#>>'{financial,own_fee}')::boolean, false), 'fee_per_student', s.terms#>>'{financial,fee_per_student}', 'fee_includes_gst', s.terms#>'{financial,fee_includes_gst}', 'pricing_method', s.terms#>>'{financial,pricing_method}',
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

const number = (v: string | number | null | undefined) => (v == null ? null : new Decimal(v).toFixed(2));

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
    const list = await rows<Omit<LobbyRow, 'needs' | 'suggestions' | 'suggested_engagement_order' | 'suggested_from'>>(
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
    for (const row of list) {
      const s = pickOrder(row.client_engagement_order, fallbacks);
      const b = { ...row, suggested_engagement_order: s.order, suggested_from: s.from };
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
      if (c === 'uq_courses_name') throw AppError.duplicate('This course already exists here. Choose it, or give the new one another name.');
      throw err;
    }
  },

  /*
   * Q-65: a person configures this started batch: its Annexure and fee, asked for every batch, and its engagement order (saved
   * before). A fee other than the one of its course under that Annexure is kept for this batch alone (configured_fee) until it starts. It then goes on by itself like any other (modules/batches/start.ts); the batches of its course wait for their own.
   */
  async configure(who: By, id: string, { annexure_type_id, fee }: { annexure_type_id?: string; fee?: FeeInput & { milestone_config_set_id: string | null } } = {}) {
    return transaction(async (tx) => {
      const b = await one<{ name: string | null; status: string; source: string; configured_at: Date | null; course_id: string | null; start_date: string | null; annexure_type_id: string | null }>(
        'SELECT name, status, source, configured_at, course_id, start_date, annexure_type_id FROM batches WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
        [id],
        tx,
      );
      if (!b) throw AppError.notFound('Batch not found');
      if (b.status !== 'DRAFT' || b.source !== 'API') throw AppError.state('Only a started batch that waits for its approval is configured here.');
      if (!b.configured_at) {
        const annexure = annexure_type_id ?? b.annexure_type_id;
        if (annexure_type_id && annexure_type_id !== b.annexure_type_id) {
          if (!(await one('SELECT 1 FROM annexure_types WHERE id = $1 AND is_active', [annexure_type_id], tx))) throw AppError.validation([{ field: 'body.annexure_type_id', message: 'Choose an Annexure that is in use' }]);
          await tx.query(`UPDATE batches SET annexure_type_id = $2, field_sources = field_sources || '{"annexure_type_id": "MANUAL"}'::jsonb WHERE id = $1`, [id, annexure_type_id]);
        }
        let own: OwnFee | null = null;
        if (fee) {
          if (!b.course_id || !b.start_date) throw AppError.state('The course and the start date of this batch are needed first.');
          checkFee(fee, b.start_date);
          if (fee.milestone_config_set_id) await checkMilestoneSet(tx, b.course_id, annexure!, fee.milestone_config_set_id);
          const entered = { ...fee, fee_per_student: number(fee.fee_per_student)!, gst_rate: number(fee.gst_rate)!, billing_units: number(fee.billing_units), bid_reference: fee.bid_reference ?? null };
          const ofCourse = await one<{ fee_per_student: string; fee_includes_gst: boolean; pricing_method: string; billing_units: string | null; tax_treatment: string; gst_rate: string; milestone_config_set_id: string | null }>(
            `SELECT fee_per_student, fee_includes_gst, pricing_method, billing_units, tax_treatment, gst_rate, milestone_config_set_id FROM course_financial_configs
             WHERE course_id = $1 AND annexure_type_id = $2 AND status = 'ACTIVE' AND effective_from <= $3::date AND (effective_to IS NULL OR effective_to >= $3::date)
             ORDER BY effective_from DESC LIMIT 1`,
            [b.course_id, annexure, b.start_date],
            tx,
          );
          const same =
            ofCourse &&
            number(ofCourse.fee_per_student) === entered.fee_per_student && ofCourse.fee_includes_gst === entered.fee_includes_gst && ofCourse.pricing_method === entered.pricing_method &&
            number(ofCourse.billing_units) === entered.billing_units && ofCourse.tax_treatment === entered.tax_treatment && number(ofCourse.gst_rate) === entered.gst_rate &&
            ofCourse.milestone_config_set_id === entered.milestone_config_set_id;
          if (!same) own = entered;
        }
        await tx.query('UPDATE batches SET configured_at = now(), configured_by = $2, configured_fee = $3::jsonb, updated_at = now(), updated_by = $2 WHERE id = $1', [id, who.id, own && json(own)]);
        await audit(tx, who, {
          action: 'batch.configure', entity: 'batch', recordId: id,
          before: { configured_at: null, ...(annexure !== b.annexure_type_id ? { annexure_type_id: b.annexure_type_id } : {}) },
          after: { configured: true, ...(annexure !== b.annexure_type_id ? { annexure_type_id: annexure } : {}), ...(own ? { fee_for_this_batch_only: true, ...own } : {}) },
          reason: 'Configured in Started Courses',
        });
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
