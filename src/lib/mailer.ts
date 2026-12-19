import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../config/env';

/*
 * Outgoing mail through the SMTP server of the environment (SMTP_HOST, …; see .env.example). Without SMTP_HOST no mail is sent
 * and what is waiting stays waiting. A password is only ever sent over TLS.
 */
export interface Mail {
  id: string;
  to: string[];
  subject: string;
  text: string;
  attachments: { filename: string; content: Buffer; contentType: string }[];
}
type Send = (m: Mail) => Promise<void>;

let transport: Transporter | null = null;
const smtp: Send = async (m) => {
  transport ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    requireTLS: !env.SMTP_SECURE && !!env.SMTP_USER,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS ?? '' } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  const domain = env.SMTP_FROM?.match(/@([^>\s]+)/)?.[1] ?? 'invoicing.local';
  /* The same mail tried twice keeps its id, so a mail server can tell it is the same. */
  await transport.sendMail({ from: env.SMTP_FROM, to: m.to, subject: m.subject, text: m.text, attachments: m.attachments, messageId: `<${m.id}@${domain}>` });
};

let replaced: Send | null = null;
/* Tests put their own sender here; null = the SMTP server again. */
export const replaceMailer = (send: Send | null): void => {
  replaced = send;
};

export const mailConfigured = (): boolean => !!replaced || !!(env.SMTP_HOST && env.SMTP_FROM);
export const sendMail: Send = (m) => (replaced ?? smtp)(m);
