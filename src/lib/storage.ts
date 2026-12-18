import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { env } from '../config/env';

/*
 * Files on local disk under STORAGE_DIR (evidence documents, later the generated PDFs). The key is made here (folder + random
 * id + extension), never from a user's file name, so a key can never point outside the storage folder.
 */
const KEY = /^[a-z_]{2,30}\/\d{4}\/[0-9a-f-]{36}\.[a-z0-9]{1,5}$/;

const fullPath = (key: string) => {
  if (!KEY.test(key)) throw new Error('Invalid storage key');
  return path.join(env.storageDir, ...key.split('/'));
};

export async function saveFile(folder: string, ext: string, data: Buffer): Promise<{ key: string; sha256: string; size: number }> {
  const key = `${folder}/${new Date().getUTCFullYear()}/${randomUUID()}.${ext}`;
  const file = fullPath(key);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data, { flag: 'wx' });
  return { key, sha256: createHash('sha256').update(data).digest('hex'), size: data.length };
}

export const readFile = (key: string) => createReadStream(fullPath(key));

export const readBytes = (key: string): Promise<Buffer> => fs.readFile(fullPath(key));

export const removeFile = (key: string) => fs.rm(fullPath(key), { force: true });

/*
 * The file types accepted as evidence, recognised by their first bytes (not by the name or the browser's word for it).
 * CSV has no signature: it must be plain text.
 */
const TYPES = [
  { ext: 'pdf', mime: 'application/pdf', magic: [0x25, 0x50, 0x44, 0x46] },
  { ext: 'png', mime: 'image/png', magic: [0x89, 0x50, 0x4e, 0x47] },
  { ext: 'jpg', mime: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  { ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', magic: [0x50, 0x4b, 0x03, 0x04] },
  { ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', magic: [0x50, 0x4b, 0x03, 0x04] },
  { ext: 'xls', mime: 'application/vnd.ms-excel', magic: [0xd0, 0xcf, 0x11, 0xe0] },
  { ext: 'doc', mime: 'application/msword', magic: [0xd0, 0xcf, 0x11, 0xe0] },
] as const;

export const ACCEPTED = 'PDF, PNG, JPG, XLSX, XLS, DOCX, DOC or CSV';

export function sniff(fileName: string, data: Buffer): { ext: string; mime: string } | null {
  const named = path.extname(fileName).slice(1).toLowerCase().replace('jpeg', 'jpg');
  if (named === 'csv') {
    const head = data.subarray(0, 4096);
    return head.includes(0) ? null : { ext: 'csv', mime: 'text/csv' };
  }
  const t = TYPES.find((x) => x.ext === named) ?? TYPES.find((x) => x.magic.every((b, i) => data[i] === b));
  if (!t || !t.magic.every((b, i) => data[i] === b)) return null;
  return { ext: t.ext, mime: t.mime };
}
