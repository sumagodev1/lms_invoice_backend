import { one, rows, transaction, type Db } from '../../db/database';
import type { By } from '../../http/api';
import { AppError } from '../../http/errors';
import { violated } from '../../http/middleware';
import { audit, changes } from '../../lib/audit';

/*
 * The centres batches are held at. One that comes from another system (IPP) is added by the synchronization and follows it: its
 * name, code and district are changed there, not here. A centre only says where a batch is; fees and Annexures go by the course
 * (OPEN_QUESTIONS Q-55).
 */
export interface CentreRow {
  id: string;
  name: string;
  code: string | null;
  district_name: string | null;
  source: 'API' | 'MANUAL';
  external_id: string | null;
  is_active: boolean;
  batches: number;
  created_at: Date;
  updated_at: Date;
}

const SELECT = `SELECT ce.id, ce.name, ce.code, ce.district_name, ce.source, ce.external_id, ce.is_active,
    (SELECT count(*) FROM batches b WHERE b.centre_id = ce.id AND b.deleted_at IS NULL)::int AS batches, ce.created_at, ce.updated_at
  FROM centres ce WHERE ce.deleted_at IS NULL`;

export interface CentreInput {
  name: string;
  code?: string | null;
  district_name?: string | null;
  is_active?: boolean;
}

async function getCentre(id: string, db?: Db): Promise<CentreRow> {
  const c = await one<CentreRow>(`${SELECT} AND ce.id = $1`, [id], db);
  if (!c) throw AppError.notFound('Centre not found');
  return c;
}

const unique = <T>(work: () => Promise<T>) =>
  work().catch((err) => {
    const c = violated(err);
    if (c === 'uq_centres_name') throw AppError.duplicate('This centre already exists');
    if (c === 'uq_centres_code') throw AppError.duplicate('A centre with this code already exists');
    throw err;
  });

export const centresService = {
  list(q: { search?: string; is_active?: boolean }) {
    const params: unknown[] = [];
    let sql = SELECT;
    if (q.search) {
      params.push(`%${q.search.toLowerCase()}%`);
      sql += ` AND (lower(ce.name) LIKE $1 OR lower(coalesce(ce.code, '')) LIKE $1 OR lower(coalesce(ce.district_name, '')) LIKE $1)`;
    }
    if (q.is_active !== undefined) {
      params.push(q.is_active);
      sql += ` AND ce.is_active = $${params.length}`;
    }
    return rows<CentreRow>(`${sql} ORDER BY lower(ce.name), lower(coalesce(ce.district_name, '')), ce.id`, params);
  },

  get: (id: string) => getCentre(id),

  create(who: By, body: CentreInput) {
    return unique(() =>
      transaction(async (tx) => {
        const r = (await one<{ id: string }>(
          `INSERT INTO centres (name, code, district_name, is_active, source, created_by, updated_by) VALUES ($1, $2, $3, $4, 'MANUAL', $5, $5) RETURNING id`,
          [body.name, body.code ?? null, body.district_name ?? null, body.is_active ?? true, who.id],
          tx,
        ))!;
        const c = await getCentre(r.id, tx);
        await audit(tx, who, { action: 'centre.create', entity: 'centre', recordId: c.id, after: c });
        return c;
      }),
    );
  },

  update(who: By, id: string, body: Partial<CentreInput>) {
    return unique(() =>
      transaction(async (tx) => {
        await tx.query('SELECT 1 FROM centres WHERE id = $1 FOR UPDATE', [id]);
        const before = await getCentre(id, tx);
        const next = {
          name: body.name ?? before.name,
          code: body.code === undefined ? before.code : body.code,
          district_name: body.district_name === undefined ? before.district_name : body.district_name,
          is_active: body.is_active ?? before.is_active,
        };
        if (before.source === 'API') {
          const changed = (['name', 'code', 'district_name'] as const).filter((k) => next[k] !== before[k]);
          if (changed.length) throw AppError.validation(changed.map((k) => ({ field: `body.${k}`, message: 'This centre comes from the other system: change it there' })));
        }
        await tx.query('UPDATE centres SET name = $2, code = $3, district_name = $4, is_active = $5, updated_at = now(), updated_by = $6 WHERE id = $1', [
          id, next.name, next.code, next.district_name, next.is_active, who.id,
        ]);
        const after = await getCentre(id, tx);
        const d = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
        await audit(tx, who, { action: 'centre.update', entity: 'centre', recordId: id, before: d.before, after: d.after });
        return after;
      }),
    );
  },

  remove(who: By, id: string) {
    return transaction(async (tx) => {
      await tx.query('SELECT 1 FROM centres WHERE id = $1 FOR UPDATE', [id]);
      const c = await getCentre(id, tx);
      if (c.batches) throw AppError.state(`This centre has ${c.batches} batch${c.batches === 1 ? '' : 'es'}. Switch it off instead.`);
      /* Its id there is given up, so that it comes back when that system sends it again. */
      await tx.query('UPDATE centres SET deleted_at = now(), is_active = false, external_id = NULL, updated_by = $2 WHERE id = $1', [id, who.id]);
      await audit(tx, who, { action: 'centre.delete', entity: 'centre', recordId: id, before: c });
    });
  },
};

/* ── From the other system ────────────────────────────────────────────────────────────────────────────────────────── */
export interface CentreThere {
  id: string | null;
  code: string | null;
  name: string | null;
  district: string | null;
  /* The same answer gives this centre several districts: none of them replaces the one known here. */
  district_unsure?: boolean;
}

type Known = Pick<CentreRow, 'id' | 'name' | 'code' | 'district_name' | 'source' | 'external_id'>;

/*
 * The centre of here that a centre of the other system is: by its id there, else by its code, else by its name in its district;
 * one that is new is added. Its name, code and district then follow that system. null when that system does not say.
 */
export async function centreFromThere(db: Db, who: By | null, there: CentreThere): Promise<string | null> {
  if (!there.id && !there.code && !there.name) return null;
  const find = (where: string, params: unknown[]) =>
    rows<Known>(`SELECT id, name, code, district_name, source, external_id FROM centres WHERE deleted_at IS NULL AND ${where} LIMIT 2`, params, db);
  let known: Known | undefined;
  if (there.id) [known] = await find('external_id = $1', [there.id]);
  if (!known && there.code) [known] = await find('lower(code) = lower($1)', [there.code]);
  if (!known && there.name) {
    const same = await find(
      `lower(name) = lower($1) AND (district_name IS NULL OR $2::text IS NULL OR lower(district_name) = lower($2))
       AND (external_id IS NULL OR $3::text IS NULL) AND (code IS NULL OR $4::text IS NULL)`,
      [there.name, there.district, there.id, there.code],
    );
    if (same.length === 1) known = same[0];
  }
  if (!known) {
    const name = there.name ?? there.code;
    if (!name) return null;
    const r = (await one<{ id: string }>(
      `INSERT INTO centres (name, code, district_name, source, external_id) VALUES ($1, $2, $3, 'API', $4) RETURNING id`,
      [name, there.code, there.district, there.id],
      db,
    ))!;
    await audit(db, who, { action: 'centre.create', entity: 'centre', recordId: r.id, after: { id: there.id, code: there.code, name: there.name, district: there.district, source: 'API' } });
    return r.id;
  }
  /* A value that system does not give keeps what is here. */
  const next = {
    name: there.name ?? known.name,
    code: there.code ?? known.code,
    district_name: (there.district_unsure ? known.district_name : null) ?? there.district ?? known.district_name,
    external_id: known.external_id ?? there.id,
    source: 'API' as const,
  };
  const d = changes(known as unknown as Record<string, unknown>, { id: known.id, ...next });
  if (!Object.keys(d.after).length) return known.id;
  const taken = await one(
    `SELECT 1 FROM centres WHERE deleted_at IS NULL AND id <> $1 AND (lower(code) = lower($2)
       OR (lower(name) = lower($3) AND lower(coalesce(district_name, '')) = lower(coalesce($4, '')) AND lower(coalesce(code, '')) = lower(coalesce($2, ''))))`,
    [known.id, next.code, next.name, next.district_name],
    db,
  );
  if (taken) return known.id;
  await db.query('UPDATE centres SET name = $2, code = $3, district_name = $4, external_id = $5, source = $6, updated_at = now(), updated_by = NULL WHERE id = $1', [
    known.id, next.name, next.code, next.district_name, next.external_id, next.source,
  ]);
  await audit(db, who, { action: 'centre.update', entity: 'centre', recordId: known.id, before: d.before, after: d.after });
  return known.id;
}
