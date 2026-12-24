import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env';
import { database } from '../db/database';
import { audit, type AuditEntry } from '../lib/audit';
import type { Permission } from '../rbac/permissions';
import { requirePermission, requireUser, userOf } from './auth';
import { AppError, type FieldError } from './errors';
import { handle, limiter, zodDetails } from './middleware';

extendZodWithOpenApi(z);

/*
 * Every endpoint is declared once: who may call it, what it accepts, and its handler. The same declaration makes the route and
 * its documentation (openapi.ts), so the two never differ.
 *
 * The order of the checks: rate limit → who is calling → permission → the record's id (a malformed one is a record that does
 * not exist: 404) → query and body (422, every problem at once) → handler.
 */
export type Auth = 'public' | 'user';

interface Spec<P extends z.ZodTypeAny, Q extends z.ZodTypeAny, B extends z.ZodTypeAny> {
  auth: Auth;
  /* With auth user: the user needs one of these permissions, else 403. */
  can?: Permission | Permission[];
  summary: string;
  returns?: string;
  params?: P;
  notFound?: string;
  query?: Q;
  body?: B;
  /* Any multipart/form-data, read by its own handler. */
  multipart?: { receive: RequestHandler; description: string };
  /* The stricter limit of sign-in. */
  limited?: boolean;
  status?: 200 | 201;
  /* The answer is a file, not JSON. */
  file?: string;
}

export interface Context<P, Q, B> {
  req: Request;
  res: Response;
  params: P;
  query: Q;
  body: B;
}

export interface Endpoint extends Spec<z.ZodTypeAny, z.ZodTypeAny, z.ZodTypeAny> {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  path: string;
  tag: string;
}

type Infer<T extends z.ZodTypeAny> = z.infer<T>;

const authLimiter = limiter(env.AUTH_RATE_LIMIT_MAX);

const guards = (spec: { auth: Auth; can?: Permission | Permission[] }): RequestHandler[] =>
  spec.auth === 'public' ? [] : spec.can ? [requireUser, requirePermission(...[spec.can].flat())] : [requireUser];

export class Api {
  readonly router = Router();
  readonly endpoints: Endpoint[] = [];

  constructor(private readonly tag: string) {}

  get = this.add('get');
  post = this.add('post');
  put = this.add('put');
  patch = this.add('patch');
  delete = this.add('delete');

  private add(method: Endpoint['method']) {
    return <
      P extends z.ZodTypeAny = z.ZodUndefined,
      Q extends z.ZodTypeAny = z.ZodUndefined,
      B extends z.ZodTypeAny = z.ZodUndefined,
    >(
      path: string,
      spec: Spec<P, Q, B>,
      handler: (c: Context<Infer<P>, Infer<Q>, Infer<B>>) => Promise<void> | void,
    ): void => {
      this.endpoints.push({ ...spec, method, path, tag: this.tag });
      const run = handle((req, res) => {
        const params = spec.params?.safeParse(req.params);
        if (params && !params.success) throw AppError.notFound(spec.notFound ?? 'Not found');
        const details: FieldError[] = [];
        const part = (name: 'query' | 'body', schema: z.ZodTypeAny | undefined): unknown => {
          if (!schema) return undefined;
          const result = schema.safeParse(req[name] ?? {});
          if (result.success) return result.data;
          details.push(...zodDetails(result.error.issues, name));
          return undefined;
        };
        const query = part('query', spec.query);
        const body = part('body', spec.body);
        if (details.length) throw AppError.validation(details);
        return handler({ req, res, params: params?.data, query, body } as Context<Infer<P>, Infer<Q>, Infer<B>>);
      });
      this.router[method](
        path,
        ...(spec.limited ? [authLimiter] : []),
        ...guards(spec),
        ...(spec.multipart ? [spec.multipart.receive] : []),
        run,
      );
    };
  }
}

/* Who is acting, for the audit log and the *_by columns. */
export interface By {
  id: string;
  name: string;
  requestId?: string;
}

export const by = (c: { res: Response }): By => {
  const u = userOf(c.res);
  return { id: u.id, name: u.name, requestId: c.res.locals.requestId as string | undefined };
};

/* The audit row of an activity that changes nothing: a file opened, a report exported. Written before the answer is sent. */
export const record = (c: { res: Response }, e: AuditEntry): Promise<void> => audit(database(), by(c), e);
