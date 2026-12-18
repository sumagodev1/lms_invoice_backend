/*
 * What has been received on an invoice, as SQL on the invoice row `alias`: its payments less their reversals (PRD §12.4,
 * migration 0005). Used by the invoice list, the grid, the milestone status and the dashboard, so they always agree.
 */
export const receivedSql = (alias: string): string =>
  `coalesce((SELECT sum(CASE WHEN p.entry_type = 'PAYMENT' THEN p.amount ELSE -p.amount END) FROM invoice_payments p WHERE p.invoice_id = ${alias}.id), 0)`;
