import crypto from 'node:crypto';
import type { ErrorRequestHandler, NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { MulterError } from 'multer';
import type { z } from 'zod';
import { env } from '../config/env';
import { logger } from '../lib/logger';
import { AppError, ERROR_CODES, type FieldError } from './errors';
import { fail } from './respond';

export const REQUEST_ID_HEADER = 'X-Request-Id';

/* An id for every request: in the answer's header, in error answers, in the audit log and in every log line. */
export const requestId: RequestHandler = (req, res, next) => {
  const given = req.header(REQUEST_ID_HEADER);
  const id = given && /^[A-Za-z0-9._-]{8,64}$/.test(given) ? given : crypto.randomUUID();
  res.locals.requestId = id;
  (req as Request & { id: string }).id = id;
  res.setHeader(REQUEST_ID_HEADER, id);
  next();
};

/* Passes a rejected promise of a handler to the error handler. */
export const handle =
  (fn: (req: Request, res: Response) => Promise<void> | void): RequestHandler =>
  (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .catch(next);
  };

export const limiter = (max: number): RequestHandler =>
  rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: max,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    handler: (_req, res) => fail(res, 429, 'Too many requests. Please try again later.', ERROR_CODES.RATE_LIMITED),
  });

export const zodDetails = (issues: z.ZodIssue[], prefix: string): FieldError[] =>
  issues.flatMap((i) =>
    i.code === 'unrecognized_keys'
      ? i.keys.map((k) => ({ field: [prefix, ...i.path, k].join('.'), message: 'Unknown field' }))
      : [{ field: [prefix, ...i.path].join('.'), message: i.message }],
  );

export const notFound: RequestHandler = (req, res) =>
  fail(res, 404, `Route not found: ${req.method} ${req.path}`, ERROR_CODES.ROUTE_NOT_FOUND);

/* PostgreSQL errors (pg and PGlite both carry the SQLSTATE in `code`). */
const PG = { unique: '23505', foreignKey: '23503', check: '23514', notNull: '23502' };
const PG_VALUE = ['22P02', '22003', '22021', '22001', '22P05', '22007', '22008'];
/* Deadlock, serialization failure, lock not available, statement timeout: nothing was saved, and the same request may succeed again. */
const PG_BUSY = ['40P01', '40001', '55P03', '57014'];
const isDatabaseError = (err: unknown): err is { code: string; constraint?: string; message: string } =>
  typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string' &&
  /^[0-9A-Z]{5}$/.test((err as { code: string }).code) && 'severity' in err;

/* The one error handler. SQL, stack traces and settings never reach the client; they go to the log with the request id. */
export const errorHandler: ErrorRequestHandler = (err, _req, res, next: NextFunction) => {
  if (res.headersSent) return next(err);
  const id = res.locals.requestId as string | undefined;
  if (err instanceof AppError) {
    if (err.status >= 500) logger.error({ err, requestId: id }, err.message);
    return fail(res, err.status, err.message, err.code, err.details);
  }
  if (err?.type === 'entity.parse.failed') return fail(res, 400, 'Malformed JSON body', ERROR_CODES.BAD_REQUEST);
  if (err?.type === 'entity.too.large') return fail(res, 413, 'Request body too large', ERROR_CODES.PAYLOAD_TOO_LARGE);
  if (err instanceof MulterError)
    return err.code === 'LIMIT_FILE_SIZE'
      ? fail(res, 413, `The file is larger than ${env.UPLOAD_MAX_MB} MB`, ERROR_CODES.PAYLOAD_TOO_LARGE)
      : fail(res, 400, 'Invalid upload', ERROR_CODES.BAD_REQUEST);
  if (err instanceof URIError) return fail(res, 400, 'Invalid request', ERROR_CODES.BAD_REQUEST);
  if (isDatabaseError(err)) {
    logger.warn({ requestId: id, code: err.code, constraint: err.constraint, message: err.message }, 'database constraint');
    if (PG_BUSY.includes(err.code))
      return fail(res, 503, 'The record is being changed by someone else. Nothing was saved; please try again.', ERROR_CODES.SERVICE_UNAVAILABLE);
    if (err.code === PG.unique) return fail(res, 409, 'A record with the same unique value already exists', ERROR_CODES.DUPLICATE);
    if (err.code === PG.foreignKey) return fail(res, 409, 'The operation conflicts with related records', ERROR_CODES.CONFLICT);
    if (err.code === PG.check || err.code === PG.notNull || PG_VALUE.includes(err.code))
      return fail(res, 400, 'Invalid value', ERROR_CODES.BAD_REQUEST);
  }
  logger.error({ err, requestId: id }, 'unhandled error');
  return fail(res, 500, 'Something went wrong. Please try again.', ERROR_CODES.INTERNAL_ERROR);
};

/* The unique constraint a database error names, to answer with a precise message. */
export const violated = (err: unknown): string | null =>
  isDatabaseError(err) && err.code === PG.unique ? (err.constraint ?? null) : null;
