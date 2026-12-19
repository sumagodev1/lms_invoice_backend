import { createHash } from 'node:crypto';
import { database, one, rows } from '../../db/database';
import { AppError, ERROR_CODES } from '../../http/errors';
import { audit } from '../../lib/audit';
import { today } from '../../lib/dates';
import { displayDate, inr } from '../../lib/format';
import { logger } from '../../lib/logger';
import { mailConfigured, sendMail } from '../../lib/mailer';
import { readBytes } from '../../lib/storage';
import { invoicesService } from '../invoices/invoices.service';
import { receivedSql } from '../invoices/received';
import { notify } from './notifications.service';

/*
 * What runs by itself, as each Annexure is configured (OPEN_QUESTIONS Q-43, Q-44). All of it is safe to run again.
 */

/*
 * Automatic invoices: every milestone of an approved batch that nothing blocks any more, where the batch's Annexure has them
 * switched on. The invoice goes through the same checks, numbering and records as one a user asks for. A milestone whose invoice
 * was cancelled is left alone: whether and when it is replaced is a person's decision.
 */
export async function issueAutomaticInvoices() {
  const ready = await rows<{ id: string; code: string; batch_id: string; batch: string }>(
    `SELECT m.id, m.code, b.id AS batch_id, b.name AS batch
     FROM batch_milestones m JOIN batches b ON b.id = m.batch_id JOIN annexure_types a ON a.id = b.annexure_type_id
     WHERE a.auto_invoice AND b.status = 'APPROVED' AND b.deleted_at IS NULL AND m.can_generate
       AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.milestone_id = m.id)
     ORDER BY m.expected_date, b.name, m.sequence`,
  );
  let issued = 0;
  let failed = 0;
  for (const m of ready) {
    try {
      await invoicesService.generate(null, m.id);
      issued += 1;
    } catch (err) {
      /* Somebody issued it, or switched this off, a moment ago. */
      if (err instanceof AppError && err.code === ERROR_CODES.DUPLICATE) continue;
      failed += 1;
      const known = err instanceof AppError;
      if (!known) logger.error({ err, milestone: m.id }, 'automatic invoice failed');
      const reason = known ? [err.message, ...(err.details ?? []).map((d) => d.message)].join('. ') : 'Something went wrong on the server; see its log.';
      await notify(database(), {
        kind: 'INVOICE_FAILED',
        key: `invoice-failed:${m.id}:${createHash('sha256').update(reason).digest('hex').slice(0, 16)}`,
        title: `The invoice of ${m.code}, ${m.batch}, could not be issued automatically`,
        body: reason,
        batchId: m.batch_id,
        milestoneId: m.id,
      });
    }
  }
  return { ready: ready.length, issued, failed };
}

const MAX_ATTEMPTS = 6;
/* Minutes to wait after the 1st, 2nd, … failed attempt. */
const WAIT = [2, 10, 30, 120, 360];

/* Sends the invoices waiting to be mailed, each with its PDF as issued. */
export async function sendInvoiceMails() {
  const db = database();
  if (!mailConfigured()) {
    const n = (await one<{ n: number }>("SELECT count(*)::int AS n FROM invoice_mails WHERE status = 'PENDING'"))!.n;
    return { configured: false, waiting: n };
  }
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < 100; i++) {
    /* A mail whose sending was cut off (the process stopped) is taken up again after 15 minutes. */
    const mail = await one<{ id: string; invoice_id: string; recipients: string[]; attempts: number }>(
      `UPDATE invoice_mails SET status = 'SENDING', attempts = attempts + 1, claimed_at = now()
       WHERE id = (SELECT id FROM invoice_mails
                   WHERE (status = 'PENDING' AND next_attempt_at <= now()) OR (status = 'SENDING' AND claimed_at < now() - interval '15 minutes')
                   ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING id, invoice_id, recipients, attempts`,
    );
    if (!mail) break;
    const inv = (await one<{
      invoice_number: string; invoice_date: string; due_date: string; status: string; batch_id: string; milestone_id: string; milestone_code: string; milestone_name: string;
      total_amount: string; batch: string; program: string; course: string; annexure: string; seller: string; client: string; file_name: string; mime_type: string; storage_key: string;
    }>(
      `SELECT i.invoice_number, i.invoice_date, i.due_date, i.status, i.batch_id, i.milestone_id, i.milestone_code, i.milestone_name, i.total_amount::text,
              b.name AS batch, i.content->'program'->>'name' AS program, i.content->'course'->>'name' AS course, i.content->'annexure'->>'name' AS annexure,
              i.content->'seller'->>'name' AS seller, i.content->'buyer'->>'name' AS client, d.file_name, d.mime_type, d.storage_key
       FROM invoices i JOIN batches b ON b.id = i.batch_id JOIN documents d ON d.id = i.document_id WHERE i.id = $1`,
      [mail.invoice_id],
    ))!;
    if (inv.status !== 'ISSUED') {
      await db.query("UPDATE invoice_mails SET status = 'SKIPPED', last_error = 'The invoice was cancelled before it was mailed' WHERE id = $1", [mail.id]);
      continue;
    }
    try {
      await sendMail({
        id: mail.id,
        to: mail.recipients,
        subject: `Tax invoice ${inv.invoice_number}: ${inv.batch}, ${inv.milestone_code}`,
        text: [
          `Tax invoice ${inv.invoice_number} of ${displayDate(inv.invoice_date)} is attached.`,
          '',
          `Client: ${inv.client}`,
          `Program: ${inv.program}`,
          `Course: ${inv.course}`,
          `Batch: ${inv.batch}`,
          `Milestone: ${inv.milestone_code}, ${inv.milestone_name} (${inv.annexure})`,
          `Total amount: Rs. ${inr(inv.total_amount)}`,
          `Payment due: ${displayDate(inv.due_date)}`,
          '',
          inv.seller,
        ].join('\n'),
        attachments: [{ filename: inv.file_name, content: await readBytes(inv.storage_key), contentType: inv.mime_type }],
      });
      await db.transaction(async (tx) => {
        await tx.query("UPDATE invoice_mails SET status = 'SENT', sent_at = now(), last_error = NULL WHERE id = $1", [mail.id]);
        await audit(tx, null, { action: 'invoice.mailed', entity: 'invoice', recordId: mail.invoice_id, after: { to: mail.recipients } });
      });
      sent += 1;
    } catch (err) {
      failed += 1;
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 900);
      logger.error({ err, mail: mail.id }, 'invoice mail failed');
      const last = mail.attempts >= MAX_ATTEMPTS;
      await db.query(
        `UPDATE invoice_mails SET status = $2, last_error = $3, next_attempt_at = now() + make_interval(mins => $4) WHERE id = $1`,
        [mail.id, last ? 'FAILED' : 'PENDING', reason, WAIT[mail.attempts - 1] ?? 360],
      );
      if (last)
        await notify(db, {
          kind: 'MAIL_FAILED',
          key: `mail-failed:${mail.id}`,
          title: `Invoice ${inv.invoice_number} could not be mailed`,
          body: `The mail server refused it ${mail.attempts} times: ${reason}. Open the invoice to send it again.`,
          batchId: inv.batch_id,
          milestoneId: inv.milestone_id,
          invoiceId: mail.invoice_id,
        });
    }
  }
  return { configured: true, sent, failed };
}

/*
 * Reminders, each said once: a milestone that comes up within the Annexure's reminder days, one that is due and not invoiced
 * (with what it still needs), an invoice past its payment date.
 */
export async function remind() {
  const db = database();
  const when = today();
  const milestones = await rows<{
    id: string; code: string; name: string; batch_id: string; batch: string; status: string; expected_date: string; blockers: string[]; can_generate: boolean; automatic: boolean; reminder_days: number;
  }>(
    `SELECT m.id, m.code, m.name, b.id AS batch_id, b.name AS batch, m.status, m.expected_date, m.blockers, m.can_generate, a.reminder_days,
            (a.auto_invoice AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.milestone_id = m.id)) AS automatic
     FROM batch_milestones m JOIN batches b ON b.id = m.batch_id JOIN annexure_types a ON a.id = b.annexure_type_id
     WHERE a.reminder_days IS NOT NULL AND b.status = 'APPROVED' AND b.deleted_at IS NULL
       AND (m.status = 'DUE' OR (m.status IN ('NOT_DUE', 'UPCOMING') AND m.expected_date BETWEEN $1::date AND $1::date + a.reminder_days))
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.key = CASE WHEN m.status = 'DUE' THEN 'due:' ELSE 'upcoming:' END || m.id || ':' || m.expected_date)
     ORDER BY m.expected_date, b.name`,
    [when],
  );
  let added = 0;
  for (const m of milestones) {
    const due = m.status === 'DUE';
    /* About to be issued by itself: the invoice gets its own notification. */
    if (due && m.automatic && m.can_generate) continue;
    const needs = m.blockers.filter((b) => !b.startsWith('Not due before'));
    const next = needs.length
      ? `Still needed: ${needs.join('; ')}.`
      : due
        ? 'Everything it needs is there: the invoice can be generated.'
        : m.automatic
          ? 'The invoice will be issued automatically on that day.'
          : 'Everything else it needs is there.';
    if (
      await notify(db, {
        kind: due ? 'MILESTONE_DUE' : 'MILESTONE_UPCOMING',
        key: `${due ? 'due' : 'upcoming'}:${m.id}:${m.expected_date}`,
        title: due ? `${m.code} of ${m.batch} is due for invoicing since ${displayDate(m.expected_date)}` : `${m.code} of ${m.batch} comes up on ${displayDate(m.expected_date)}`,
        body: `${m.name}. ${next}`,
        batchId: m.batch_id,
        milestoneId: m.id,
      })
    )
      added += 1;
  }
  const overdue = await rows<{ id: string; invoice_number: string; due_date: string; batch_id: string; batch: string; outstanding: string }>(
    `SELECT i.id, i.invoice_number, i.due_date, i.batch_id, b.name AS batch, (i.total_amount - ${receivedSql('i')})::numeric(14,2)::text AS outstanding
     FROM invoices i JOIN batches b ON b.id = i.batch_id JOIN annexure_types a ON a.id = i.annexure_type_id
     WHERE a.reminder_days IS NOT NULL AND i.status = 'ISSUED' AND i.due_date < $1::date AND (i.total_amount - ${receivedSql('i')}) > 0
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.key = 'overdue:' || i.id)`,
    [when],
  );
  for (const i of overdue)
    if (
      await notify(db, {
        kind: 'PAYMENT_OVERDUE',
        key: `overdue:${i.id}`,
        title: `Payment of ${i.invoice_number} is overdue`,
        body: `₹${inr(i.outstanding)} of ${i.batch} was due on ${displayDate(i.due_date)}.`,
        batchId: i.batch_id,
        invoiceId: i.id,
      })
    )
      added += 1;
  return { date: when, added };
}
