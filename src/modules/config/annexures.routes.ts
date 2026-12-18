import { z } from 'zod';
import { one, rows, transaction } from '../../db/database';
import { Api, by } from '../../http/api';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { flag, hasChange, idParams, NO_CHANGE, optionalText, text } from '../../http/schemas';
import { audit, changes } from '../../lib/audit';

/*
 * Annexure types (PRD §6). The two types and their workflows are part of the module; their names, descriptions and status can
 * be changed. The workflow (which invoice service handles the type) cannot: it is what makes Annexure 1 and 2 different.
 */
export const annexuresApi = new Api('Configuration: Annexure types');

interface AnnexureRow {
  id: string;
  code: string;
  name: string;
  description: string | null;
  workflow: string;
  is_active: boolean;
  active_milestone_sets: number;
  batches: number;
}

const SELECT = `SELECT t.id, t.code, t.name, t.description, t.workflow, t.is_active,
    (SELECT count(*) FROM milestone_config_sets s WHERE s.annexure_type_id = t.id AND s.status = 'ACTIVE')::int AS active_milestone_sets,
    (SELECT count(*) FROM batches b WHERE b.annexure_type_id = t.id AND b.deleted_at IS NULL)::int AS batches
  FROM annexure_types t`;

annexuresApi.get(
  '/annexure-types',
  {
    auth: 'user',
    can: ['annexure_config.view', 'batches.view', 'financial_config.view', 'milestone_config.view'],
    summary: 'The Annexure types',
  },
  async ({ res }) => ok(res, await rows<AnnexureRow>(`${SELECT} ORDER BY t.code`)),
);

annexuresApi.patch(
  '/annexure-types/:id',
  {
    auth: 'user',
    can: 'annexure_config.configure',
    summary: 'Renames an Annexure type, changes its description, switches it on or off',
    params: idParams,
    notFound: 'Annexure type not found',
    body: z
      .object({ name: text('Name', 2, 80), description: optionalText('Description', 1000), is_active: flag('is_active') })
      .partial()
      .strict()
      .refine(hasChange, NO_CHANGE),
  },
  async (c) => {
    const result = await transaction(async (tx) => {
      const before = await one<AnnexureRow>(`${SELECT} WHERE t.id = $1 FOR UPDATE OF t`, [c.params.id], tx);
      if (!before) throw AppError.notFound('Annexure type not found');
      await tx.query('UPDATE annexure_types SET name = $2, description = $3, is_active = $4, updated_at = now(), updated_by = $5 WHERE id = $1', [
        c.params.id,
        c.body.name ?? before.name,
        c.body.description === undefined ? before.description : c.body.description,
        c.body.is_active ?? before.is_active,
        by(c).id,
      ]);
      const after = (await one<AnnexureRow>(`${SELECT} WHERE t.id = $1`, [c.params.id], tx))!;
      const d = changes(before as unknown as Record<string, unknown>, after as unknown as Record<string, unknown>);
      await audit(tx, by(c), { action: 'annexure.update', entity: 'annexure_type', recordId: c.params.id, before: d.before, after: d.after });
      return after;
    });
    ok(c.res, result, 'Annexure type saved');
  },
);
