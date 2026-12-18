import compression from 'compression';
import cors from 'cors';
import express, { type Express, type Request } from 'express';
import helmet from 'helmet';
import pinoHttp from 'pino-http';
import { env } from './config/env';
import { errorHandler, limiter, notFound, REQUEST_ID_HEADER, requestId } from './http/middleware';
import { ok } from './http/respond';
import { logger } from './lib/logger';
import { mountDocs } from './openapi';
import { apiRouter } from './routes';

export const API_PREFIX = '/api/v1';

/* Builds the app (no listening, no database connection), so tests can drive it. */
export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY);

  app.use(requestId);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as Request & { id: string }).id,
      customLogLevel: (_req, res, err) => (err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info'),
      serializers: {
        req: (r: { id: string; method: string; url: string }) => ({ id: r.id, method: r.method, path: r.url.split('?')[0] }),
        res: (r: { statusCode: number }) => ({ status: r.statusCode }),
      },
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, cb) => cb(null, !origin || env.corsOrigins.includes(origin)),
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', REQUEST_ID_HEADER],
      exposedHeaders: [REQUEST_ID_HEADER, 'Content-Disposition'],
      maxAge: 600,
    }),
  );
  app.use(compression());
  app.get(`${API_PREFIX}/health`, (_req, res) => ok(res, { status: 'ok' }, 'OK'));
  app.use(limiter(env.RATE_LIMIT_MAX));
  app.use(express.json({ limit: '1mb' }));

  if (env.API_DOCS ? env.API_DOCS === 'true' : !env.isProduction) mountDocs(app, API_PREFIX);
  app.use(API_PREFIX, apiRouter());

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
