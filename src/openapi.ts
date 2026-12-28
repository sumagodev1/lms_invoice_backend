import { OpenAPIRegistry, OpenApiGeneratorV3 } from '@asteasolutions/zod-to-openapi';
import type { Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import { apis } from './routes';

/* The API documentation, made from the same declarations as the routes (http/api.ts). */
export function openApiDocument(prefix: string) {
  const registry = new OpenAPIRegistry();
  registry.registerComponent('securitySchemes', 'bearer', { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' });
  for (const api of apis())
    for (const e of api.endpoints) {
      const description = [
        e.can ? `Permission: ${[e.can].flat().join(' or ')}.` : e.auth === 'user' ? 'Any signed-in user.' : 'Public.',
        e.returns ? `Returns: ${e.returns}.` : '',
      ]
        .filter(Boolean)
        .join(' ');
      registry.registerPath({
        method: e.method,
        path: `${prefix}${e.path.replace(/:([a-z_]+)/gi, '{$1}')}`,
        tags: [e.tag],
        summary: e.summary,
        description,
        security: e.auth === 'public' ? [] : [{ bearer: [] }],
        request: {
          ...(e.params ? { params: e.params as never } : {}),
          ...(e.query ? { query: e.query as never } : {}),
          ...(e.body ? { body: { content: { 'application/json': { schema: e.body } } } } : {}),
          ...(e.multipart
            ? { body: { description: e.multipart.description, content: { 'multipart/form-data': { schema: { type: 'object' as const } } } } }
            : {}),
        },
        responses: {
          [e.status ?? 200]: { description: e.file ? `File: ${e.file}` : 'Success: { success, status, message, data, meta? }' },
          401: { description: 'Not signed in' },
          403: { description: 'Missing permission' },
          422: { description: 'Validation failed (every problem listed)' },
        },
      });
    }
  return new OpenApiGeneratorV3(registry.definitions).generateDocument({
    openapi: '3.0.3',
    info: { title: 'SARTHI Invoicing API', version: '0.2.0', description: 'PO, Annexure-wise invoicing, milestones and payments.' },
  });
}

export function mountDocs(app: Express, prefix: string): void {
  const doc = openApiDocument(prefix);
  app.get(`${prefix}/docs.json`, (_req, res) => res.json(doc));
  app.use(`${prefix}/docs`, swaggerUi.serve, swaggerUi.setup(doc));
}
