import { one, type Db } from '../../db/database';

/*
 * The engagement order filled in for a batch that has none of its own (Configure in Started Courses, the batch form): the one of
 * its client (else the default client), else the last one entered on a batch, else one on any client. It is a suggestion that a
 * person keeps or changes; a batch prints only what was entered for it or its client (domain/invoice.ts).
 */
export type OrderFrom = 'CLIENT' | 'LAST_BATCH' | 'OTHER_CLIENT';
export interface OrderFallbacks {
  last_batch: string | null;
  other_client: string | null;
}

export const clientOrderSql = (b: string) =>
  `(SELECT cl.engagement_order FROM clients cl WHERE cl.is_active AND (cl.id = ${b}.client_id OR (${b}.client_id IS NULL AND cl.is_default)) LIMIT 1)`;

export const orderFallbacks = async (db: Db): Promise<OrderFallbacks> =>
  (await one<OrderFallbacks>(
    `SELECT (SELECT x.engagement_order FROM batches x WHERE x.deleted_at IS NULL AND btrim(coalesce(x.engagement_order, '')) <> ''
             ORDER BY x.updated_at DESC, x.id LIMIT 1) AS last_batch,
            (SELECT cl.engagement_order FROM clients cl WHERE cl.is_active AND btrim(coalesce(cl.engagement_order, '')) <> ''
             ORDER BY cl.updated_at DESC, cl.id LIMIT 1) AS other_client`,
    [],
    db,
  ))!;

export function pickOrder(client: string | null, f: OrderFallbacks): { order: string | null; from: OrderFrom | null } {
  if (client?.trim()) return { order: client, from: 'CLIENT' };
  if (f.last_batch) return { order: f.last_batch, from: 'LAST_BATCH' };
  if (f.other_client) return { order: f.other_client, from: 'OTHER_CLIENT' };
  return { order: null, from: null };
}

/* For a batch of this client (none = the default client). */
export async function suggestedOrder(db: Db, clientId: string | null): Promise<{ order: string | null; from: OrderFrom | null }> {
  const client = await one<{ engagement_order: string | null }>(
    `SELECT engagement_order FROM clients WHERE is_active AND ${clientId ? 'id = $1' : 'is_default'} LIMIT 1`,
    clientId ? [clientId] : [],
    db,
  );
  return pickOrder(client?.engagement_order ?? null, await orderFallbacks(db));
}
