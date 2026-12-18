import { one, type Db } from '../db/database';

/*
 * Every write on something that belongs to a batch locks the batch first, then its milestones, verifications, invoices or
 * differences. So the writes on one batch run one after another: none waits for another in a circle (a deadlock), and none
 * decides on values another is changing (an invoice issued on a verification that is being withdrawn, or a refresh writing
 * "Generated" over a payment recorded meanwhile).
 *
 * Call it before locking the row itself. A row that does not exist locks nothing: the caller then answers 404.
 */
type OfBatch = 'batch_milestones' | 'milestone_verifications' | 'invoices' | 'batch_sync_conflicts';

export async function lockBatchOf(db: Db, table: OfBatch, id: string): Promise<void> {
  const row = await one<{ batch_id: string }>(`SELECT batch_id FROM ${table} WHERE id = $1`, [id], db);
  if (row) await db.query('SELECT 1 FROM batches WHERE id = $1 FOR UPDATE', [row.batch_id]);
}
