/*
 * What the system a batch comes from keeps of it, as SQL on batch `alias`: the name of that system (its connection), or null when
 * it is kept here.
 */
const connection = (alias: string, gives: string) =>
  `(SELECT k.name FROM api_configurations k WHERE k.id = ${alias}.api_configuration_id AND ${gives})`;

/*
 * The number of students, where batches start in that system (auto_start) and it gives the number. SARTHI takes it over and does
 * not change it (OPEN_QUESTIONS Q-50); only the count of one invoice can be changed, with a reason.
 */
export const studentsFromSql = (alias: string): string => connection(alias, `k.auto_start AND k.field_mapping->>'approved_quantity' IS NOT NULL`);

/*
 * The end of the batch, where batches start in that system and it says when one has ended: milestones on the completion of the
 * batch wait for it (OPEN_QUESTIONS Q-54).
 */
export const endFromSql = (alias: string): string => connection(alias, `k.auto_start AND k.field_mapping->>'ended_at' IS NOT NULL`);

/* The centre, once that system has given it. */
export const centreFromSql = (alias: string): string =>
  connection(
    alias,
    `${alias}.field_sources->>'centre_id' = 'API' AND coalesce(k.field_mapping->>'centre_external_id', k.field_mapping->>'centre_code', k.field_mapping->>'centre_name') IS NOT NULL`,
  );
