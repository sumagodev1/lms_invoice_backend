import type { Response } from 'express';
import { z } from 'zod';
import { Api, record } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { ok } from '../../http/respond';
import { isoDate, paging, uuid } from '../../http/schemas';
import { REPORT_KEYS } from './report.definitions';
import { reportsService } from './reports.service';

/* Financial reports (PRD §15): on screen with reports.view; to Excel or PDF with reports.export as well. Nothing here writes. */
export const reportsApi = new Api('Financial reports');

const keyParams = z.object({ key: z.enum(REPORT_KEYS) }).strict();
const filters = {
  search: z.string().trim().max(100).optional(),
  from: isoDate('From').optional(),
  to: isoDate('To').optional(),
  program_id: uuid.optional(),
  course_id: uuid.optional(),
  centre_id: uuid.optional(),
  batch_id: uuid.optional(),
  annexure_type_id: uuid.optional(),
  milestone_code: z.string().trim().toUpperCase().max(10).optional(),
  status: z.string().trim().toUpperCase().max(40).optional(),
};

const mayView = (c: { res: Response }) => {
  if (!can(userOf(c.res), 'reports.view')) throw AppError.forbidden('You do not have access to the financial reports.');
};

reportsApi.get(
  '/reports',
  { auth: 'user', can: 'reports.view', summary: 'The financial reports, with what their date range applies to and their status filter' },
  async (c) => ok(c.res, reportsService.list()),
);

reportsApi.get(
  '/reports/:key',
  {
    auth: 'user',
    can: 'reports.view',
    summary: 'A report for the filters: its rows, with its columns, totals (of every row, not only this page) and notes in meta',
    params: keyParams,
    notFound: 'Report not found',
    query: z.object({ ...filters, ...paging }).strict(),
  },
  async (c) => {
    const { page, limit, ...q } = c.query;
    const r = await reportsService.view(c.params.key, q, { page, limit });
    ok(c.res, r.data, undefined, r.meta);
  },
);

reportsApi.get(
  '/reports/:key/export',
  {
    auth: 'user',
    can: 'reports.export',
    summary: 'The whole report for the filters as an Excel workbook or a PDF',
    params: keyParams,
    notFound: 'Report not found',
    query: z.object({ ...filters, format: z.enum(['xlsx', 'pdf']) }).strict(),
    file: 'The Excel workbook or PDF',
  },
  async (c) => {
    mayView(c);
    const { format, ...q } = c.query;
    const f = await reportsService.export(c.params.key, q, format);
    await record(c, { action: 'report.export', entity: 'report', recordId: c.params.key, after: { ...q, file_name: f.file_name } });
    c.res.setHeader('Content-Type', f.mime_type);
    c.res.setHeader('Content-Length', String(f.bytes.length));
    c.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.file_name)}`);
    c.res.setHeader('X-Content-Type-Options', 'nosniff');
    c.res.setHeader('Cache-Control', 'no-store');
    c.res.end(f.bytes);
  },
);
