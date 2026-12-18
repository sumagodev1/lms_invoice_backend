import type { Endpoint } from '../../src/http/api';
import { apis } from '../../src/routes';

/* docs/API.md: every endpoint with who may call it, from the same declarations as the routes. */
const access = (e: Endpoint) => (e.auth === 'public' ? 'Public' : e.can ? [e.can].flat().map((p) => `\`${p}\``).join(' or ') : 'Any signed-in user');

export function apiMarkdown(): string {
  const out = [
    '# SARTHI Invoicing API',
    '',
    'Made from the endpoint declarations: do not edit by hand. After changing an endpoint run `npm run docs:api` in `invoice_api`.',
    '',
    'Every path starts with `/api/v1`. Sign in with `POST /auth/login` and send `Authorization: Bearer <token>`. Answers are',
    '`{ success, status, message, data, meta? }`; errors have `error: { code, requestId, details? }` (401 not signed in, 403 no permission,',
    '404 no such record, 409 not possible in its state or a duplicate, 422 every invalid field listed, 503 try again). The fields of each',
    'request are in the interactive documentation at `/api/v1/docs` (on by default outside production; `API_DOCS=true` switches it on).',
  ];
  for (const api of apis()) {
    out.push('', `## ${api.endpoints[0]!.tag}`, '', '| Method | Path | Permission | What it does |', '|---|---|---|---|');
    for (const e of api.endpoints) out.push(`| ${e.method.toUpperCase()} | \`${e.path}\` | ${access(e)} | ${e.summary.replace(/\|/g, '\\|').replace(/\s+/g, ' ')} |`);
  }
  return `${out.join('\n')}\n`;
}
