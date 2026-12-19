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

export const pathValue = (obj: unknown, path: string): unknown =>
  path === '' ? obj : path.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);

/* The dot paths of a record's fields, to help set the mapping (values are not returned). */
export function fieldPaths(record: unknown, prefix = '', out: string[] = []): string[] {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    if (prefix) out.push(prefix);
    return out;
  }
  for (const [k, v] of Object.entries(record as Record<string, unknown>)) fieldPaths(v, prefix ? `${prefix}.${k}` : k, out);
  return out.slice(0, 200);
}
