import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { env } from '../config/env';

/* Passwords: bcrypt. */
export const hashPassword = (plain: string) => bcrypt.hash(plain, env.BCRYPT_ROUNDS);
export const checkPassword = (plain: string, hash: string) => bcrypt.compare(plain, hash);
/* Compared against when the email is unknown, so both answers take as long. */
export const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 4);

/*
 * Stored credentials of the third-party API: AES-256-GCM with SECRETS_KEY, as "v1.<iv>.<tag>.<ciphertext>" (base64). The plain
 * value never leaves the server.
 */
const KEY = Buffer.from(env.SECRETS_KEY, 'base64');

export function encrypt(plain: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

export function decrypt(sealed: string): string {
  const [version, iv, tag, data] = sealed.split('.');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unreadable stored secret');
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}
