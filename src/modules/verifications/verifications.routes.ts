import multer from 'multer';
import { z } from 'zod';
import { env } from '../../config/env';
import { Api, by, record } from '../../http/api';
import { can, userOf } from '../../http/auth';
import { AppError } from '../../http/errors';
import { created, ok } from '../../http/respond';
import { idParams, isoDate, optionalText, reason } from '../../http/schemas';
import { ACCEPTED } from '../../lib/storage';
import { batchesService } from '../batches/batches.service';
import { verificationsService } from './verifications.service';

/* The placement of a batch and its evidence (PRD §6.2, §19). */
export const verificationsApi = new Api('Placement verification');

const count = (label: string) =>
  z
    .number({ required_error: `${label} is required`, invalid_type_error: `${label} must be a number` })
    .int(`${label} must be a whole number`)
    .min(0, `${label} cannot be negative`);

verificationsApi.get(
  '/batches/:id/verifications',
  { auth: 'user', can: 'verifications.view', summary: 'The placement verifications of the batch, newest first, with documents and figures, and any verification of an earlier kind', params: idParams, notFound: 'Batch not found' },
  async (c) => {
    await batchesService.get(c.params.id);
    ok(c.res, await verificationsService.list(c.params.id));
  },
);

verificationsApi.post(
  '/batches/:id/verifications',
  {
    auth: 'user',
    can: 'verifications.create',
    summary: 'Submits the placement figures of the batch (one live verification per batch)',
    status: 201,
    params: idParams,
    notFound: 'Batch not found',
    body: z
      .object({
        event_date: isoDate('Date'),
        remarks: optionalText('Remarks', 2000).optional(),
        placement: z
          .object({
            successful_candidates: count('Successful candidates').min(1, 'Successful candidates must be at least 1'),
            employed: count('Employed candidates'),
            self_employed: count('Self-employed candidates'),
            in_both: count('Candidates counted in both').default(0),
          })
          .strict(),
      })
      .strict(),
  },
  async (c) => created(c.res, await verificationsService.submit(by(c), c.params.id, c.body), 'Placement submitted'),
);

verificationsApi.get(
  '/verifications/:id',
  { auth: 'user', can: 'verifications.view', summary: 'One verification', params: idParams, notFound: 'Verification not found' },
  async (c) => ok(c.res, await verificationsService.get(c.params.id)),
);

verificationsApi.post(
  '/verifications/:id/approve',
  {
    auth: 'user',
    can: 'verifications.approve',
    summary: 'Approves a submitted verification',
    params: idParams,
    notFound: 'Verification not found',
    body: z.object({ remarks: optionalText('Remarks', 2000).optional() }).strict(),
  },
  async (c) => ok(c.res, await verificationsService.decide(by(c), c.params.id, true, c.body.remarks ?? null), 'Verification approved'),
);

verificationsApi.post(
  '/verifications/:id/reject',
  {
    auth: 'user',
    can: 'verifications.reject',
    summary: 'Rejects a submitted verification, with a reason',
    params: idParams,
    notFound: 'Verification not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await verificationsService.decide(by(c), c.params.id, false, c.body.reason), 'Verification rejected'),
);

verificationsApi.post(
  '/verifications/:id/withdraw',
  {
    auth: 'user',
    can: ['verifications.create', 'verifications.approve'],
    summary: 'Withdraws a verification entered by mistake, with a reason (an approved one needs the approve permission)',
    params: idParams,
    notFound: 'Verification not found',
    body: z.object({ reason }).strict(),
  },
  async (c) =>
    ok(
      c.res,
      await verificationsService.withdraw(by(c), c.params.id, c.body.reason, can(userOf(c.res), 'verifications.approve')),
      'Verification withdrawn',
    ),
);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: env.UPLOAD_MAX_MB * 1024 * 1024, files: 1, fields: 5 } });

verificationsApi.post(
  '/verifications/:id/documents',
  {
    auth: 'user',
    can: 'verifications.create',
    summary: `Adds a document (${ACCEPTED}, at most ${env.UPLOAD_MAX_MB} MB) to a verification waiting for approval`,
    status: 201,
    params: idParams,
    notFound: 'Verification not found',
    multipart: {
      receive: upload.single('file'),
      description: 'Fields: `file` (the document) and `kind` (its document code, e.g. PLACEMENT_EVIDENCE)',
    },
  },
  async (c) => {
    const kind = z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9_]{2,40}$/, 'Document kind: 2 to 40 capital letters, digits or _')
      .safeParse(c.req.body?.kind);
    const file = c.req.file;
    const errors = [
      ...(kind.success ? [] : [{ field: 'body.kind', message: kind.error.issues[0]?.message ?? 'Choose the document kind' }]),
      ...(file ? [] : [{ field: 'file', message: 'Choose a file' }]),
    ];
    if (errors.length || !kind.success || !file) throw AppError.validation(errors);
    created(c.res, await verificationsService.attach(by(c), c.params.id, kind.data, file), 'Document added');
  },
);

verificationsApi.delete(
  '/verification-documents/:id',
  {
    auth: 'user',
    can: 'verifications.create',
    summary: 'Removes a document from a verification waiting for approval (kept in the history)',
    params: idParams,
    notFound: 'Document not found',
    body: z.object({ reason }).strict(),
  },
  async (c) => ok(c.res, await verificationsService.removeDocument(by(c), c.params.id, c.body.reason), 'Document removed'),
);

verificationsApi.get(
  '/verification-documents/:id/download',
  { auth: 'user', can: 'verifications.view', summary: 'Downloads a verification document', params: idParams, notFound: 'Document not found', file: 'The document' },
  async (c) => {
    const d = await verificationsService.download(c.params.id);
    await record(c, { action: 'document.download', entity: 'verification', recordId: d.owner_id, after: { document_id: c.params.id, file_name: d.file_name } });
    c.res.setHeader('Content-Type', d.mime_type);
    c.res.setHeader('Content-Length', String(d.size_bytes));
    c.res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(d.file_name)}`);
    c.res.setHeader('X-Content-Type-Options', 'nosniff');
    await new Promise<void>((resolve, reject) => {
      d.stream.on('error', reject).on('end', resolve).pipe(c.res);
    });
  },
);
