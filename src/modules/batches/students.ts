/*
 * The name of the system that keeps the number of students of batch `alias`, as SQL; null when it is kept here. It is the
 * connection its batches start in (auto_start), when it gives that number. SARTHI takes the number over and does not change it
 * (OPEN_QUESTIONS Q-50); only the count of one invoice can be changed, with a reason.
 */
export const studentsFromSql = (alias: string): string =>
  `(SELECT k.name FROM api_configurations k WHERE k.id = ${alias}.api_configuration_id AND k.auto_start AND k.field_mapping->>'approved_quantity' IS NOT NULL)`;
