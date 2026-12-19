import { one, rows, transaction, type Db } from '../../db/database';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { audit, changes } from '../../lib/audit';

/*
 * Program and Course masters (PRD §4.2, §4.4 "reuse existing Program and Course Masters"). A record exists once: names are
 * unique (a course per program and category), codes and third-party ids are unique. One in use cannot be deleted, only
 * switched off; a switched-off record is no longer offered for new batches, and what already uses it stays.
 */
export interface ProgramRow {
  id: string;
  name: string;
  code: string | null;
  description: string | null;
  source: 'API' | 'MANUAL';
  external_id: string | null;
  is_active: boolean;
  courses: number;
  batches: number;
  created_at: Date;
  updated_at: Date;
}

const PROGRAM_SELECT = `SELECT p.id, p.name, p.code, p.description, p.source, p.external_id, p.is_active,
    (SELECT count(*) FROM courses c WHERE c.program_id = p.id AND c.deleted_at IS NULL)::int AS courses,
    (SELECT count(*) FROM batches b WHERE b.program_id = p.id AND b.deleted_at IS NULL)::int AS batches,
    p.created_at, p.updated_at
  FROM programs p WHERE p.deleted_at IS NULL`;

export interface CourseRow {
  id: string;
  program_id: string;
  program_name: string;
  name: string;
  code: string | null;
  category: string | null;
  duration_value: number | null;
  duration_unit: 'DAYS' | 'WEEKS' | 'MONTHS' | null;
  sac_code: string | null;
  source: 'API' | 'MANUAL';
  external_id: string | null;
  is_active: boolean;
  batches: number;
  financial_configs: number;
  /* The Annexures this course has active fees for: one of them is the Annexure of its batches. */
  annexures: { id: string; name: string }[];
  created_at: Date;
  updated_at: Date;
}

const COURSE_SELECT = `SELECT c.id, c.program_id, p.name AS program_name, c.name, c.code, c.category, c.duration_value,
    c.duration_unit, c.sac_code, c.source, c.external_id, c.is_active,
    (SELECT count(*) FROM batches b WHERE b.course_id = c.id AND b.deleted_at IS NULL)::int AS batches,
    (SELECT count(*) FROM course_financial_configs f WHERE f.course_id = c.id)::int AS financial_configs,
    coalesce((SELECT jsonb_agg(DISTINCT jsonb_build_object('id', a.id, 'name', a.name)) FROM course_financial_configs f
       JOIN annexure_types a ON a.id = f.annexure_type_id WHERE f.course_id = c.id AND f.status = 'ACTIVE'), '[]') AS annexures,
    c.created_at, c.updated_at
  FROM courses c JOIN programs p ON p.id = c.program_id WHERE c.deleted_at IS NULL`;

const MESSAGES: Record<string, string> = {
  uq_programs_name: 'A program with this name already exists',
  uq_programs_code: 'A program with this code already exists',
  uq_courses_name: 'This program already has a course with this name and category',
  uq_courses_code: 'A course with this code already exists',
};
const unique = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    const c = violated(err);
    if (c && MESSAGES[c]) throw AppError.duplicate(MESSAGES[c]);
    throw err;
  });

export async function getProgram(id: string, db?: Db): Promise<ProgramRow> {
  const p = await one<ProgramRow>(`${PROGRAM_SELECT} AND p.id = $1`, [id], db);
  if (!p) throw AppError.notFound('Program not found');
  return p;
}

export async function getCourse(id: string, db?: Db): Promise<CourseRow> {
  const c = await one<CourseRow>(`${COURSE_SELECT} AND c.id = $1`, [id], db);
  if (!c) throw AppError.notFound('Course not found');
  return c;
}

export interface ProgramInput {
  name: string;
  code?: string | null;
  description?: string | null;
  is_active?: boolean;
}

export interface CourseInput {
  program_id: string;
  name: string;
  code?: string | null;
  category?: string | null;
  duration_value?: number | null;
  duration_unit?: 'DAYS' | 'WEEKS' | 'MONTHS' | null;
  sac_code?: string | null;
  is_active?: boolean;
}

export const programsService = {
  list(q: { search?: string; is_active?: boolean }) {
    const params: unknown[] = [];
    let sql = PROGRAM_SELECT;
    if (q.search) {
      params.push(`%${q.search.toLowerCase()}%`);
      sql += ` AND (lower(p.name) LIKE $1 OR lower(coalesce(p.code, '')) LIKE $1)`;
    }
    if (q.is_active !== undefined) {
      params.push(q.is_active);
      sql += ` AND p.is_active = $${params.length}`;
    }
    return rows<ProgramRow>(`${sql} ORDER BY lower(p.name)`, params);
  },

  get: (id: string) => getProgram(id),

  create(who: By, body: ProgramInput) {
    return unique(() =>
      transaction(async (tx) => {
        const r = await tx.query<{ id: string }>(
          `INSERT INTO programs (name, code, description, is_active, source, created_by, updated_by)
           VALUES ($1, $2, $3, $4, 'MANUAL', $5, $5) RETURNING id`,
          [body.name, body.code ?? null, body.description ?? null, body.is_active ?? true, who.id],
        );
        const p = await getProgram(r.rows[0]!.id, tx);
        await audit(tx, who, { action: 'program.create', entity: 'program', recordId: p.id, after: p });
        return p;
      }),
    );
  },

  update(who: By, id: string, body: Partial<ProgramInput>) {
    return unique(() =>
      transaction(async (tx) => {
        await tx.query('SELECT 1 FROM programs WHERE id = $1 FOR UPDATE', [id]);
        const before = await getProgram(id, tx);
        await tx.query(
          'UPDATE programs SET name = $2, code = $3, description = $4, is_active = $5, updated_at = now(), updated_by = $6 WHERE id = $1',
          [
            id,
            body.name ?? before.name,
            body.code === undefined ? before.code : body.code,
            body.description === undefined ? before.description : body.description,
            body.is_active ?? before.is_active,
            who.id,
          ],
        );
        const after = await getProgram(id, tx);
        const d = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
        await audit(tx, who, { action: 'program.update', entity: 'program', recordId: id, before: d.before, after: d.after });
        return after;
      }),
    );
  },

  remove(who: By, id: string) {
    return transaction(async (tx) => {
      await tx.query('SELECT 1 FROM programs WHERE id = $1 FOR UPDATE', [id]);
      const p = await getProgram(id, tx);
      if (p.courses || p.batches)
        throw AppError.state(`This program has ${p.courses} course(s) and ${p.batches} batch(es). Switch it off instead.`);
      await tx.query('UPDATE programs SET deleted_at = now(), is_active = false, updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'program.delete', entity: 'program', recordId: id, before: p });
    });
  },
};

const checkDuration = (v: number | null | undefined, u: string | null | undefined) => {
  if ((v == null) !== (u == null))
    throw AppError.validation([{ field: 'body.duration_unit', message: 'Give both the duration and its unit, or neither' }]);
};

async function assertProgramUsable(db: Db, programId: string) {
  const p = await one<{ is_active: boolean }>('SELECT is_active FROM programs WHERE id = $1 AND deleted_at IS NULL', [programId], db);
  if (!p) throw AppError.validation([{ field: 'body.program_id', message: 'Choose an existing program' }]);
  if (!p.is_active) throw AppError.validation([{ field: 'body.program_id', message: 'This program is switched off' }]);
}

export const coursesService = {
  list(q: { program_id?: string; search?: string; is_active?: boolean }) {
    const params: unknown[] = [];
    let sql = COURSE_SELECT;
    if (q.program_id) {
      params.push(q.program_id);
      sql += ` AND c.program_id = $${params.length}`;
    }
    if (q.search) {
      params.push(`%${q.search.toLowerCase()}%`);
      sql += ` AND (lower(c.name) LIKE $${params.length} OR lower(coalesce(c.code, '')) LIKE $${params.length})`;
    }
    if (q.is_active !== undefined) {
      params.push(q.is_active);
      sql += ` AND c.is_active = $${params.length}`;
    }
    return rows<CourseRow>(`${sql} ORDER BY lower(p.name), lower(c.name), lower(coalesce(c.category, ''))`, params);
  },

  get: (id: string) => getCourse(id),

  create(who: By, body: CourseInput) {
    checkDuration(body.duration_value, body.duration_unit);
    return unique(() =>
      transaction(async (tx) => {
        await assertProgramUsable(tx, body.program_id);
        const r = await tx.query<{ id: string }>(
          `INSERT INTO courses (program_id, name, code, category, duration_value, duration_unit, is_active, sac_code, source, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'MANUAL', $9, $9) RETURNING id`,
          [body.program_id, body.name, body.code ?? null, body.category ?? null, body.duration_value ?? null, body.duration_unit ?? null, body.is_active ?? true, body.sac_code ?? null, who.id],
        );
        const c = await getCourse(r.rows[0]!.id, tx);
        await audit(tx, who, { action: 'course.create', entity: 'course', recordId: c.id, after: c });
        return c;
      }),
    );
  },

  update(who: By, id: string, body: Partial<CourseInput>) {
    return unique(() =>
      transaction(async (tx) => {
        await tx.query('SELECT 1 FROM courses WHERE id = $1 FOR UPDATE', [id]);
        const before = await getCourse(id, tx);
        if (body.program_id && body.program_id !== before.program_id) {
          if (before.batches || before.financial_configs)
            throw AppError.state('This course has batches or financial configurations; its program cannot change.');
          await assertProgramUsable(tx, body.program_id);
        }
        const next = {
          program_id: body.program_id ?? before.program_id,
          name: body.name ?? before.name,
          code: body.code === undefined ? before.code : body.code,
          category: body.category === undefined ? before.category : body.category,
          duration_value: body.duration_value === undefined ? before.duration_value : body.duration_value,
          duration_unit: body.duration_unit === undefined ? before.duration_unit : body.duration_unit,
          is_active: body.is_active ?? before.is_active,
          sac_code: body.sac_code === undefined ? before.sac_code : body.sac_code,
        };
        checkDuration(next.duration_value, next.duration_unit);
        await tx.query(
          `UPDATE courses SET program_id = $2, name = $3, code = $4, category = $5, duration_value = $6, duration_unit = $7,
             is_active = $8, sac_code = $9, updated_at = now(), updated_by = $10 WHERE id = $1`,
          [id, next.program_id, next.name, next.code, next.category, next.duration_value, next.duration_unit, next.is_active, next.sac_code, who.id],
        );
        const after = await getCourse(id, tx);
        const d = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
        await audit(tx, who, { action: 'course.update', entity: 'course', recordId: id, before: d.before, after: d.after });
        return after;
      }),
    );
  },

  remove(who: By, id: string) {
    return transaction(async (tx) => {
      await tx.query('SELECT 1 FROM courses WHERE id = $1 FOR UPDATE', [id]);
      const c = await getCourse(id, tx);
      if (c.batches || c.financial_configs)
        throw AppError.state(`This course has ${c.batches} batch(es) and ${c.financial_configs} financial configuration(s). Switch it off instead.`);
      await tx.query('UPDATE courses SET deleted_at = now(), is_active = false, updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'course.delete', entity: 'course', recordId: id, before: c });
    });
  },
};
