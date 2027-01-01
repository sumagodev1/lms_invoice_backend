import JSZip from 'jszip';
import { AppError } from '../http/errors';

/*
 * Reads the table of an Annexure from its Word file (OPEN_QUESTIONS Q-80): the headings, the widths of the columns and the text of
 * every cell, in the order of the file. Nothing is interpreted beyond finding the columns of the serial number, the programme and
 * the duration by their headings; rates stay text and never become a fee (Q-24).
 */
export interface AnnexureTable {
  columns: { label: string; width: number }[];
  rows: { kind: 'COURSE' | 'HEADING'; sr_no: string | null; programme: string | null; duration: string | null; cells: string[] }[];
}

const MAX_XML = 20 * 1024 * 1024;
const MAX_ROWS = 500;
const wrong = (message: string) => AppError.validation([{ field: 'file', message }], message);

/* The text of the document, unpacked with a limit: what a small file says of its own size is not believed. */
async function documentXml(data: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(data).catch(() => null);
  const part = zip?.file('word/document.xml');
  if (!part) throw wrong('This is not a Word file (.docx). Save the Annexure as .docx in Word and choose it again.');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const stream = part.nodeStream();
    stream.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_XML) {
        stream.pause();
        reject(wrong('This Word file is too large to read.'));
      } else chunks.push(c);
    });
    stream.on('error', () => reject(wrong('This Word file is damaged and cannot be read.')));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex?: string, n?: string, name?: string) => {
    if (name) return ENTITY[name] ?? all;
    const code = hex ? parseInt(hex, 16) : Number(n);
    return code > 31 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
  });

interface Cell {
  text: string;
  span: number;
  /* Joined with the cell above it. */
  continued: boolean;
}
interface Found {
  widths: number[];
  rows: Cell[][];
}

/* The tables of the document itself; a table inside a cell only adds its text to that cell. */
function tablesOf(xml: string): Found[] {
  const out: Found[] = [];
  let depth = 0;
  let table: Found | null = null;
  let cell: Cell | null = null;
  const attribute = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
  for (const m of xml.matchAll(/<(\/?)w:(tbl|gridCol|tr|tc|gridSpan|vMerge|p|br|tab|t)(?=[\s/>])([^>]*)>([^<]*)/g)) {
    const [, slash, name, rest] = m;
    const close = slash === '/';
    if (name === 'tbl') {
      if (close) {
        if (--depth === 0) table = null;
      } else if (++depth === 1) out.push((table = { widths: [], rows: [] }));
      continue;
    }
    if (!table) continue;
    if (depth === 1) {
      if (name === 'gridCol' && !close) table.widths.push(Number(attribute(rest!, 'w:w')) || 1);
      else if (name === 'tr' && !close) table.rows.push([]);
      else if (name === 'tc' && !close) table.rows.at(-1)?.push((cell = { text: '', span: 1, continued: false }));
      else if (name === 'tc') cell = null;
      else if (name === 'gridSpan' && cell) cell.span = Math.min(Math.max(Number(attribute(rest!, 'w:val')) || 1, 1), 60);
      else if (name === 'vMerge' && cell) cell.continued = attribute(rest!, 'w:val') !== 'restart';
    }
    if (!cell) continue;
    if (name === 't' && !close && !rest!.endsWith('/')) cell.text += decode(m[4]!);
    else if ((name === 'p' && close) || name === 'br') cell.text += '\n';
    else if (name === 'tab') cell.text += ' ';
  }
  for (const t of out) for (const r of t.rows) for (const c of r) c.text = c.text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n').slice(0, 2000);
  return out;
}

/* One text for each column: a cell over several columns has its text in the first, one joined with that above it has the same. */
function spread(row: Cell[], columns: number, above: string[] | undefined): string[] {
  const cells: string[] = [];
  for (const c of row) {
    cells.push(c.continued ? (above?.[cells.length] ?? '') : c.text);
    for (let n = 1; n < c.span; n++) cells.push('');
  }
  while (cells.length < columns) cells.push('');
  return cells.slice(0, columns);
}

const SERIAL = /^(sr|s|sl|serial)\b\.?|^no\.?$|^#$/i;
const PROGRAMME = /programme|program\b|course/i;
const DURATION = /duration/i;
const line = (s: string) => s.replace(/\s+/g, ' ').trim();

export async function readAnnexureTable(data: Buffer): Promise<AnnexureTable> {
  const tables = tablesOf(await documentXml(data));
  const columnsOf = (row: Cell[] | undefined) => (row ?? []).flatMap((c) => [line(c.text), ...Array<string>(c.span - 1).fill('')]);
  const isHead = (labels: string[]) => labels.some((l) => SERIAL.test(l)) && labels.some((l) => PROGRAMME.test(l));
  const start = tables.findIndex((t) => isHead(columnsOf(t.rows[0])));
  if (start < 0) throw wrong('No Annexure table was found in this file. Its first row must have the headings, among them "Sr." and "Training Programme".');
  const head = columnsOf(tables[start]!.rows[0]);
  const serial = head.findIndex((l) => SERIAL.test(l));
  const programme = head.findIndex((l, n) => n !== serial && PROGRAMME.test(l));
  const duration = head.findIndex((l) => DURATION.test(l));
  const rows: AnnexureTable['rows'] = [];
  let above: string[] | undefined;
  /* Word often has one table for each page: those after it that go on with the same columns belong to it. */
  for (const [n, t] of tables.slice(start).entries()) {
    const body = isHead(columnsOf(t.rows[0])) ? t.rows.slice(1) : t.rows;
    const goesOn = columnsOf(t.rows[0]).length === head.length && (body !== t.rows || body.some((r) => /^\d/.test(line(spread(r, head.length, undefined)[serial]!))));
    if (n > 0 && !goesOn) break;
    for (const r of body) {
      const cells = spread(r, head.length, above);
      above = cells;
      if (!cells.some(Boolean)) continue;
      const course = Boolean(/\d/.test(cells[serial]!) && r.length > 1 && cells[programme]);
      rows.push({
        kind: course ? 'COURSE' : 'HEADING',
        sr_no: course ? line(cells[serial]!).replace(/\.$/, '') : null,
        programme: course ? line(cells[programme]!) : null,
        duration: course && duration >= 0 ? line(cells[duration]!) || null : null,
        cells,
      });
      if (rows.length > MAX_ROWS) throw wrong(`An Annexure can have at most ${MAX_ROWS} rows.`);
    }
  }
  if (!rows.some((r) => r.kind === 'COURSE')) throw wrong('The Annexure table in this file has no numbered rows.');
  const widths = tables[start]!.widths;
  return { columns: head.map((label, n) => ({ label, width: widths[n] ?? 1000 })), rows };
}
