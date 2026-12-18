import jwt from 'jsonwebtoken';
import { env } from '../config/env';

/*
 * Sessions: a signed token with the user's id and their password version. A token from before the password was last changed
 * is refused, so a password change signs out every other device.
 */
const ISSUER = 'sarthi-invoicing';

export const passwordVersion = (changedAt: Date | string): number => Math.floor(new Date(changedAt).getTime() / 1000);

export function issueSession(userId: string, changedAt: Date | string): { token: string; expiresAt: string } {
  const token = jwt.sign({ pv: passwordVersion(changedAt) }, env.SESSION_SECRET, {
    subject: userId,
    issuer: ISSUER,
    algorithm: 'HS256',
    expiresIn: Math.round(env.SESSION_HOURS * 3600),
  });
  const { exp } = jwt.decode(token) as { exp: number };
  return { token, expiresAt: new Date(exp * 1000).toISOString() };
}

export function readSession(token: string): { id: string; pv: number } | null {
  try {
    const p = jwt.verify(token, env.SESSION_SECRET, { issuer: ISSUER, algorithms: ['HS256'] }) as jwt.JwtPayload;
    if (typeof p.sub !== 'string' || typeof p.pv !== 'number') return null;
    return { id: p.sub, pv: p.pv };
  } catch {
    return null;
  }
}
