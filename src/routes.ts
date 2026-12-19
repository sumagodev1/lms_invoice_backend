import { Router } from 'express';
import type { Api } from './http/api';
import { jobsApi } from './jobs/jobs.routes';
import { accessApi } from './modules/access/access.routes';
import { authApi } from './modules/access/auth.routes';
import { notificationsApi } from './modules/automation/notifications.routes';
import { lobbyApi } from './modules/batches/lobby.routes';
import { batchesApi } from './modules/batches/batches.routes';
import { billingApi } from './modules/billing/billing.routes';
import { annexuresApi } from './modules/config/annexures.routes';
import { financialConfigApi } from './modules/config/financial.routes';
import { milestoneConfigApi } from './modules/config/milestones.routes';
import { integrationsApi } from './modules/integrations/integrations.routes';
import { invoicesApi } from './modules/invoices/invoices.routes';
import { paymentsApi } from './modules/payments/payments.routes';
import { dashboardApi } from './modules/dashboard/dashboard.routes';
import { mastersApi } from './modules/masters/masters.routes';
import { poApi } from './modules/po/po.routes';
import { reportsApi } from './modules/reports/reports.routes';
import { settingsApi } from './modules/settings/settings';
import { verificationsApi } from './modules/verifications/verifications.routes';

/* Every API module, in the order of the documentation. */
export const apis = (): Api[] => [
  authApi,
  accessApi,
  mastersApi,
  annexuresApi,
  milestoneConfigApi,
  financialConfigApi,
  batchesApi,
  verificationsApi,
  poApi,
  invoicesApi,
  paymentsApi,
  dashboardApi,
  reportsApi,
  billingApi,
  integrationsApi,
  settingsApi,
  notificationsApi,
  lobbyApi,
  jobsApi,
];

export function apiRouter(): Router {
  const router = Router();
  for (const api of apis()) router.use(api.router);
  return router;
}
