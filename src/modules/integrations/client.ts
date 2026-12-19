import { decrypt } from '../../lib/secrets';

/*
 * The call to the third-party batch API (PRD §4.1, §4.3). Nothing about the API is assumed: the URL, method, authentication,
 * where the records are in the answer and which answer field feeds which SARTHI field all come from the API configuration,
 * set from the API's documentation (OPEN_QUESTIONS Q-9).
 */
export interface ApiConfigRow {
  id: string;
  name: string;
  base_url: string;
  endpoint: string;
  http_method: 'GET' | 'POST';
  auth_type: 'NONE' | 'API_KEY_HEADER' | 'BEARER' | 'BASIC';
  auth_header_name: string | null;
  credentials_encrypted: string | null;
  request_params: Record<string, unknown>;
  records_path: string;
  field_mapping: FieldMapping;
  date_format: string;
  timeout_ms: number;
  /* Programs and courses that are new are added; a batch that has started there goes on here by itself (batches/start.ts). */
  auto_start: boolean;
}

/* The SARTHI fields a record can feed, each with the dot path of the answer field (set on the API Configuration screen). */
export const MAPPABLE = [
  'external_id',
  'name',
  'program_external_id',
  'program_code',
  'program_name',
  'course_external_id',
  'course_code',
  'course_name',
  'batch_quantity',
  'approved_quantity',
  'start_date',
  'end_date',
  'annexure_code',
  'batch_code',
  'centre_external_id',
  'centre_code',
  'centre_name',
  'district_name',
  'started_at',
  'ended_at',
] as const;
export type Mappable = (typeof MAPPABLE)[number];
export type FieldMapping = Partial<Record<Mappable, string>>;

export type Credentials = { key: string } | { token: string } | { username: string; password: string };

const MAX_BYTES = 20 * 1024 * 1024;

export class ApiCallError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}

/* The URL of the call; the endpoint is a path on the base URL and can never lead to another host. */
export function callUrl(c: Pick<ApiConfigRow, 'base_url' | 'endpoint' | 'http_method' | 'request_params'>): URL {
  const base = new URL(c.base_url);
  const url = new URL(c.endpoint.replace(/^\/*/, ''), base.href.endsWith('/') ? base.href : `${base.href}/`);
  if (url.origin !== base.origin) throw new ApiCallError('The endpoint must be a path on the base URL');
  if (c.http_method === 'GET')
    for (const [k, v] of Object.entries(c.request_params ?? {})) if (v !== null && v !== undefined) url.searchParams.set(k, String(v));
  return url;
}

function authHeaders(c: ApiConfigRow): Record<string, string> {
  if (c.auth_type === 'NONE') return {};
  if (!c.credentials_encrypted) throw new ApiCallError('The API credentials have not been entered');
  const cred = JSON.parse(decrypt(c.credentials_encrypted)) as Record<string, string>;
  if (c.auth_type === 'API_KEY_HEADER') return { [c.auth_header_name ?? 'X-API-Key']: cred.key ?? '' };
  if (c.auth_type === 'BEARER') return { Authorization: `Bearer ${cred.token ?? ''}` };
  return { Authorization: `Basic ${Buffer.from(`${cred.username ?? ''}:${cred.password ?? ''}`).toString('base64')}` };
}

export const pathValue = (obj: unknown, path: string): unknown =>
  path === '' ? obj : path.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);

/* Calls the API and returns the list of records found at `records_path`. */
export async function fetchRecords(c: ApiConfigRow): Promise<{ httpStatus: number; records: unknown[] }> {
  const url = callUrl(c);
  const headers: Record<string, string> = { Accept: 'application/json', ...authHeaders(c) };
  const init: RequestInit = { method: c.http_method, headers, signal: AbortSignal.timeout(c.timeout_ms), redirect: 'error' };
  if (c.http_method === 'POST') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(c.request_params ?? {});
  }
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    const e = err as Error & { cause?: { code?: string } };
    if (e.name === 'TimeoutError') throw new ApiCallError(`The API did not answer within ${c.timeout_ms / 1000} seconds`);
    throw new ApiCallError(`The API could not be reached${e.cause?.code ? ` (${e.cause.code})` : ''}`);
  }
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > MAX_BYTES) throw new ApiCallError('The API answer is too large', res.status);
  const body = await res.text();
  if (body.length > MAX_BYTES) throw new ApiCallError('The API answer is too large', res.status);
  if (!res.ok) throw new ApiCallError(`The API answered with HTTP ${res.status}${res.status === 401 || res.status === 403 ? ': it does not accept the token or key' : res.status === 404 ? ': the address is not known there' : ''}`, res.status);
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    throw new ApiCallError('The API answer is not JSON', res.status);
  }
  const records = pathValue(data, c.records_path);
  if (!Array.isArray(records))
    throw new ApiCallError(c.records_path ? `No list of records at "${c.records_path}" in the API answer` : 'The API answer is not a list of records', res.status);
  return { httpStatus: res.status, records };
}

/* The dot paths of a record's fields, to help set the mapping (values are not returned). */
export function fieldPaths(record: unknown, prefix = '', out: string[] = []): string[] {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    if (prefix) out.push(prefix);
    return out;
  }
  for (const [k, v] of Object.entries(record as Record<string, unknown>)) fieldPaths(v, prefix ? `${prefix}.${k}` : k, out);
  return out.slice(0, 200);
}
