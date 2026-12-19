import { z } from 'zod';
import type { Response } from 'express';
import { Api } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { idParams, isoDate, paging, uuid } from '../../http/schemas';
import { dashboardService } from './dashboard.service';

/*
 * Higher Authority dashboard (PRD §13). Each section has its own permission (§14); every section also needs access to the
 * dashboard itself (management_dashboard.view). Management has view-only permissions by default; nothing here writes.
 */
export const dashboardApi = new Api('Dashboards');

const filters = {
  from: isoDate('From').optional(),
  to: isoDate('To').optional(),
  program_id: uuid.optional(),
  course_id: uuid.optional(),
  centre_id: uuid.optional(),
  batch_id: uuid.optional(),
  annexure_type_id: uuid.optional(),
  milestone_code: z.string().trim().toUpperCase().max(10).optional(),
  invoice_status: z.enum(['GENERATED', 'NOT_GENERATED']).optional(),
  payment_status: z.enum(['PAYMENT_PENDING', 'PARTIALLY_PAID', 'PAID', 'OVERDUE']).optional(),
};
const filterQuery = z.object(filters).strict();
const pagedQuery = z.object({ ...filters, ...paging }).strict();

const dashboard = (c: { res: Response }) => {
  if (!can(userOf(c.res), 'management_dashboard.view')) throw AppError.forbidden('You do not have access to the management dashboard.');
};

dashboardApi.get(
  '/dashboard/summary',
  { auth: 'user', can: 'management_dashboard.view_summary', summary: 'Summary cards (§13.2), for the filters', query: filterQuery },
  async (c) => {
    dashboard(c);
    ok(c.res, await dashboardService.summary(c.query));
  },
);

dashboardApi.get(
  '/dashboard/batches',
  { auth: 'user', can: 'management_dashboard.view_batches', summary: 'Batch-wise financial overview (§13.3)', query: pagedQuery },
  async (c) => {
    dashboard(c);
    const { page, limit, ...f } = c.query;
    const r = await dashboardService.batches(f, { page, limit });
    ok(c.res, r.data, undefined, r.meta);
  },
);

dashboardApi.get(
  '/dashboard/batches/:id',
  {
    auth: 'user',
    can: 'management_dashboard.view_batches',
    summary: 'One batch: quantities, milestones and their configuration, amounts, received, outstanding; payment and quantity history when allowed',
    params: idParams,
    notFound: 'Batch not found',
  },
  async (c) => {
    dashboard(c);
    const u = userOf(c.res);
    ok(
      c.res,
      await dashboardService.batch(c.params.id, {
        payments: can(u, 'management_dashboard.view_payments'),
        quantities: can(u, 'management_dashboard.view_quantities'),
      }),
    );
  },
);

dashboardApi.get(
  '/dashboard/programs',
  { auth: 'user', can: 'management_dashboard.view_programs', summary: 'Program-wise overview (§13.4)', query: filterQuery },
  async (c) => {
    dashboard(c);
    ok(c.res, await dashboardService.programs(c.query));
  },
);

dashboardApi.get(
  '/dashboard/courses',
  { auth: 'user', can: 'management_dashboard.view_programs', summary: 'Course-wise overview (§13.5)', query: filterQuery },
  async (c) => {
    dashboard(c);
    ok(c.res, await dashboardService.courses(c.query));
  },
);

dashboardApi.get(
  '/dashboard/centres',
  { auth: 'user', can: 'management_dashboard.view_programs', summary: 'Centre-wise overview: courses, batches, students and amounts; batches without a centre together, last', query: filterQuery },
  async (c) => {
    dashboard(c);
    ok(c.res, await dashboardService.centres(c.query));
  },
);

dashboardApi.get(
  '/dashboard/quantities',
  { auth: 'user', can: 'management_dashboard.view_quantities', summary: 'Student quantity-wise overview (§13.6): original, approved and each configured milestone', query: pagedQuery },
  async (c) => {
    dashboard(c);
    const { page, limit, ...f } = c.query;
    const r = await dashboardService.quantities(f, { page, limit });
    ok(c.res, r.data, undefined, r.meta);
  },
);

dashboardApi.get(
  '/dashboard/milestones',
  { auth: 'user', can: 'management_dashboard.view_payments', summary: 'Milestone-wise payment overview (§13.7)', query: pagedQuery },
  async (c) => {
    dashboard(c);
    const { page, limit, ...f } = c.query;
    const r = await dashboardService.milestones(f, { page, limit });
    ok(c.res, r.data, undefined, r.meta);
  },
);

dashboardApi.get(
  '/dashboard/receivables',
  {
    auth: 'user',
    can: 'management_dashboard.view_receivables',
    summary: 'Upcoming receivables for the next 7 (§13.8) or 30 (§13.9) calendar days; each milestone counted once',
    query: z.object({ ...filters, days: z.enum(['7', '30']).default('7').transform(Number) }).strict(),
  },
  async (c) => {
    dashboard(c);
    const { days, ...f } = c.query;
    ok(c.res, await dashboardService.receivables(f, days));
  },
);

dashboardApi.get(
  '/dashboard/outstanding',
  {
    auth: 'user',
    can: 'management_dashboard.view_outstanding',
    summary: 'Due for generation, payment pending, partially paid, overdue, fully paid and Not Eligible (§13.10)',
    query: filterQuery,
  },
  async (c) => {
    dashboard(c);
    ok(c.res, await dashboardService.outstanding(c.query));
  },
);

dashboardApi.get(
  '/dashboard/charts',
  { auth: 'user', can: 'management_dashboard.view_summary', summary: 'The data of the dashboard charts (§13.12)', query: filterQuery },
  async (c) => {
    dashboard(c);
    ok(c.res, await dashboardService.charts(c.query));
  },
);

dashboardApi.get(
  '/invoicing/dashboard',
  {
    auth: 'user',
    can: 'invoicing_dashboard.view',
    summary: 'The invoicing dashboard: milestones by status, amounts, what is due for invoicing and what is coming up',
    query: filterQuery,
  },
  async (c) => ok(c.res, await dashboardService.invoicing(c.query)),
);
