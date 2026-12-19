import { MAPPABLE, pathValue, type FieldMapping, type Mappable } from './fields';

/*
 * Reads out of the answer itself where its list of batches is and which of its fields is which, so that an address and the access
 * are all that has to be entered (project owner, 2026-12-19; OPEN_QUESTIONS Q-62). It runs while a connection has no batch id yet,
 * and what it finds is kept on the connection, where it can be seen and changed. Only names that plainly say what they are count,
 * and only when the values fit; whatever is not recognised stays empty and is never guessed, because students and dates decide
 * what is invoiced.
 */
export interface Recognised {
  records_path: string;
  field_mapping: FieldMapping;
  date_format: string;
}

type Kind = 'id' | 'text' | 'whole' | 'day' | 'moment';
/* Best name first. A path is compared without its dots, dashes and capitals: course.code, course_code and courseCode are one. */
const NAMES: Record<Mappable, [Kind, ...string[]]> = {
  external_id: ['id', 'batchid', 'id', 'batchuuid', 'uuid', 'batchcode', 'code', 'batchnumber', 'batchno'],
  batch_code: ['text', 'batchcode', 'code', 'batchnumber', 'batchno'],
  name: ['text', 'batchname', 'name', 'batchtitle', 'title'],
  program_external_id: ['text', 'programid'],
  program_code: ['text', 'programcode'],
  program_name: ['text', 'programname', 'program'],
  course_external_id: ['text', 'courseid'],
  course_code: ['text', 'coursecode'],
  course_name: ['text', 'coursename', 'coursetitle', 'course'],
  centre_external_id: ['text', 'centreid'],
  centre_code: ['text', 'centrecode'],
  centre_name: ['text', 'centrename', 'centre'],
  district_name: ['text', 'districtname', 'centredistrictname', 'centredistrict', 'district'],
  batch_quantity: ['whole', 'batchsize', 'size', 'batchquantity', 'quantity', 'batchcapacity', 'capacity'],
  approved_quantity: ['whole', 'approvedcandidates', 'approvedstudents', 'approvedquantity', 'batchstudents', 'students', 'studentcount', 'studentscount', 'numberofstudents', 'noofstudents', 'totalstudents'],
  start_date: ['day', 'batchstartdate', 'startdate'],
  end_date: ['day', 'batchenddate', 'enddate'],
  started_at: ['moment', 'batchstartedat', 'startedat'],
  ended_at: ['moment', 'batchendedat', 'endedat'],
  annexure_code: ['text', 'annexurecode', 'annexuretype', 'annexure'],
};

const plain = (path: string) => path.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/center/g, 'centre').replace(/programme/g, 'program');
const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/* What a path on the connection may be made of. */
const KEY = /^[A-Za-z0-9_$-]+$/;
const DAY = /^\d{1,4}[-/]\d{1,2}[-/]\d{1,4}(?:[T ].*)?$/;

const fits: Record<Exclude<Kind, 'id'>, (v: unknown) => boolean> = {
  text: (v) => typeof v === 'string' || typeof v === 'number',
  whole: (v) => (typeof v === 'number' ? Number.isInteger(v) : typeof v === 'string' && /^\s*\d+\s*$/.test(v)),
  day: (v) => typeof v === 'string' && DAY.test(v.trim()),
  moment: (v) => (typeof v === 'string' || typeof v === 'number') && !Number.isNaN(new Date(v).getTime()),
};

/* Every path of the records; a field that is empty in one record may be filled in another. */
function pathsOf(records: unknown[]): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, prefix: string, depth: number) => {
    if (!isObject(v)) {
      if (prefix) out.add(prefix);
      return;
    }
    if (depth < 5) for (const [k, inner] of Object.entries(v)) if (KEY.test(k)) walk(inner, prefix ? `${prefix}.${k}` : k, depth + 1);
  };
  for (const r of records.slice(0, 500)) walk(r, '', 0);
  return [...out];
}

function fieldsOf(records: unknown[]): FieldMapping {
  const paths = pathsOf(records);
  const found: FieldMapping = {};
  for (const field of MAPPABLE) {
    const [kind, ...names] = NAMES[field];
    const path = names
      .flatMap((n) => paths.filter((p) => plain(p) === n))
      .find((p) => {
        const values = records.map((r) => pathValue(r, p));
        const filled = values.filter(present);
        /* What identifies a batch is there in every record and never twice. */
        if (kind === 'id') return filled.length === records.length && filled.every(fits.text) && new Set(filled.map(String)).size === records.length;
        /* Nobody may have ended a batch yet: a date or a number that is empty everywhere still says what it is. */
        return filled.every(fits[kind]) && (filled.length > 0 || kind !== 'text');
      });
    if (path) found[field] = path;
  }
  /* A program is looked up by one of the two; by its code or name it is also found when it was entered here by hand. */
  if (found.program_code || found.program_name) delete found.program_external_id;
  return found;
}

/* How days are written, when the values say so beyond doubt. */
function dateFormat(records: unknown[], m: FieldMapping, entered: string): string {
  const days = [m.start_date, m.end_date].flatMap((p) => (p ? records.map((r) => pathValue(r, p)) : [])).filter((v): v is string => typeof v === 'string' && DAY.test(v.trim())).map((v) => v.trim());
  if (!days.length) return entered;
  if (days.every((d) => /^\d{4}-/.test(d))) return 'YYYY-MM-DD';
  if (days.every((d) => /^\d{1,2}-\d{1,2}-\d{4}$/.test(d))) return 'DD-MM-YYYY';
  const parts = days.map((d) => /^(\d{1,2})\/(\d{1,2})\/\d{4}$/.exec(d));
  if (parts.every(Boolean)) {
    if (parts.some((p) => Number(p![1]) > 12)) return 'DD/MM/YYYY';
    if (parts.some((p) => Number(p![2]) > 12)) return 'MM/DD/YYYY';
  }
  return entered;
}

/* The lists of records in an answer, the outermost first. */
function listsOf(data: unknown): { path: string; list: unknown[] }[] {
  const out: { path: string; list: unknown[] }[] = [];
  let level: [string, unknown][] = [['', data]];
  for (let depth = 0; depth < 5 && level.length; depth += 1) {
    const next: [string, unknown][] = [];
    for (const [path, v] of level) {
      if (Array.isArray(v)) {
        if (v.every(isObject)) out.push({ path, list: v });
      } else if (isObject(v)) for (const [k, inner] of Object.entries(v)) if (KEY.test(k)) next.push([path ? `${path}.${k}` : k, inner]);
    }
    level = next;
  }
  return out;
}

export type Reading =
  | { records: unknown[]; recognised: Recognised | null }
  /* Nothing in the answer that identifies a batch; `fields` are those it has. */
  | { fields: string[] };

/* Fields entered by hand stay as they are. An answer without any batch recognises nothing yet: the next one does. */
export function recognise(data: unknown, entered: Recognised): Reading {
  const all = listsOf(data);
  const lists = entered.records_path ? [...all.filter((l) => l.path === entered.records_path), ...all.filter((l) => l.path !== entered.records_path)] : all;
  const filled = lists.filter((l) => l.list.length);
  for (const { path, list } of filled) {
    const field_mapping = { ...fieldsOf(list), ...entered.field_mapping };
    if (field_mapping.external_id) return { records: list, recognised: { records_path: path, field_mapping, date_format: dateFormat(list, field_mapping, entered.date_format) } };
  }
  if (!filled.length && lists.length) return { records: [], recognised: null };
  return { fields: filled.length ? pathsOf(filled[0]!.list) : [] };
}
