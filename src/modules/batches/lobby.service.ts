import { database, one, rows, transaction } from '../../db/database';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { audit } from '../../lib/audit';
import { needsOf, WAITING_COLUMNS, type Need, type WaitingBatch } from './start';

/*
 * The lobby: batches that came from the other system, or are approved, and whose milestones have not started because something
 * is still missing (modules/batches/start.ts). It only shows and answers what is missing; the batches go on by themselves.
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
  needs: Need[];
  /* Courses of the same program that could be the one it is called there: same name or code. */
  suggestions: { id: string; name: string; code: string | null; category: string | null }[];
}

const FROM = `FROM batches b LEFT JOIN programs p ON p.id = b.program_id LEFT JOIN courses c ON c.id = b.course_id
  LEFT JOIN annexure_types t ON t.id = b.annexure_type_id LEFT JOIN centres ce ON ce.id = b.centre_id
  WHERE b.deleted_at IS NULL AND ((b.status = 'DRAFT' AND b.source = 'API')
    OR (b.status = 'APPROVED' AND NOT EXISTS (SELECT 1 FROM batch_financial_snapshots s WHERE s.batch_id = b.id)))`;

const suggest = (b: WaitingBatch) =>
  rows<LobbyRow['suggestions'][number]>(
    `SELECT id, name, code, category FROM courses
     WHERE deleted_at IS NULL AND is_active AND ($1::uuid IS NULL OR program_id = $1) AND (lower(name) = lower($2) OR lower(code) = lower($3))
     ORDER BY created_at LIMIT 5`,
    [b.program_id, b.external_course?.name ?? '', b.external_course?.code ?? ''],
  );

export const lobbyService = {
  async list() {
    const list = await rows<Omit<LobbyRow, 'needs' | 'suggestions'>>(
      `SELECT ${WAITING_COLUMNS}, b.external_id, b.external_code, ce.code AS centre_code, ce.name AS centre_name, ce.district_name, b.external_started_at, b.external_ended_at,
              p.name AS program_name, c.name AS course_name, t.name AS annexure_name, b.created_at
       ${FROM} ORDER BY b.start_date NULLS LAST, b.created_at, b.id LIMIT 500`,
    );
    const out: LobbyRow[] = [];
    for (const b of list) out.push({ ...b, needs: await needsOf(database(), b), suggestions: b.course_id ? [] : await suggest(b) });
    return out;
  },

  count: async () => (await one<{ waiting: number }>(`SELECT count(*)::int AS waiting ${FROM}`))!,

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
};
