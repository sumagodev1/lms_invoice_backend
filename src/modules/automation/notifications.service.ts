import { one, rows, type Db } from '../../db/database';
import type { User } from '../../http/auth';
import { pageMeta } from '../../http/respond';
import { today } from '../../lib/dates';
import type { Permission } from '../../rbac/permissions';
import { receivedSql } from '../invoices/received';

/*
 * Notifications (OPEN_QUESTIONS Q-44): what happened by itself, and reminders of what is coming up or late. Everyone with the
 * permission in `audience` sees one; each user marks it read for themselves. A reminder is shown only while it is still true.
 */
export type NotificationKind =
  | 'BATCH_WAITING'
  | 'BATCH_STARTED'
  | 'BATCH_ENDED'
  | 'BATCH_CHANGED'
  | 'STUDENTS_CHANGED'
  | 'INVOICE_ISSUED'
  | 'INVOICE_FAILED'
  | 'MAIL_FAILED'
  | 'MILESTONE_UPCOMING'
  | 'MILESTONE_DUE'
  | 'PAYMENT_OVERDUE';

const AUDIENCE: Record<NotificationKind, Permission> = {
  BATCH_WAITING: 'batches.edit',
  BATCH_STARTED: 'batches.view',
  BATCH_ENDED: 'invoices.view',
  BATCH_CHANGED: 'batches.edit',
  STUDENTS_CHANGED: 'invoices.view',
  INVOICE_ISSUED: 'invoices.view',
  INVOICE_FAILED: 'invoices.generate',
  MAIL_FAILED: 'invoices.generate',
  MILESTONE_UPCOMING: 'invoices.view',
  MILESTONE_DUE: 'invoices.view',
  PAYMENT_OVERDUE: 'payments.view',
};

export interface Notice {
  kind: NotificationKind;
  /* The same key is never said twice. */
  key: string;
  title: string;
  body: string;
  batchId?: string | null;
  milestoneId?: string | null;
  invoiceId?: string | null;
}

/* Returns whether it was new. */
export async function notify(db: Db, n: Notice): Promise<boolean> {
  const r = await one(
    `INSERT INTO notifications (kind, key, title, body, audience, batch_id, milestone_id, invoice_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (key) DO NOTHING RETURNING id`,
    [n.kind, n.key, n.title, n.body, AUDIENCE[n.kind], n.batchId ?? null, n.milestoneId ?? null, n.invoiceId ?? null],
    db,
  );
  return !!r;
}

/* Those of the last 180 days that this user may see and that still hold. $1 = the user, $2 = their permissions, $3 = today. */
const FROM = `FROM notifications n
  LEFT JOIN batch_milestones m ON m.id = n.milestone_id
  LEFT JOIN invoices i ON i.id = n.invoice_id
  LEFT JOIN batches b ON b.id = n.batch_id
  LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
  WHERE n.audience IN (SELECT jsonb_array_elements_text($2::jsonb)) AND n.created_at > now() - interval '180 days'
    AND CASE n.kind
      WHEN 'BATCH_WAITING' THEN b.status = 'DRAFT' AND b.deleted_at IS NULL
      WHEN 'BATCH_CHANGED' THEN EXISTS (SELECT 1 FROM batch_sync_conflicts x WHERE x.batch_id = n.batch_id AND x.status = 'OPEN')
      WHEN 'MILESTONE_UPCOMING' THEN m.status IN ('NOT_DUE', 'UPCOMING') AND m.expected_date > $3::date
      WHEN 'MILESTONE_DUE' THEN m.status = 'DUE'
      WHEN 'INVOICE_FAILED' THEN m.status = 'DUE'
      WHEN 'PAYMENT_OVERDUE' THEN i.status = 'ISSUED' AND (i.total_amount - ${receivedSql('i')}) > 0
      WHEN 'MAIL_FAILED' THEN i.status = 'ISSUED' AND NOT EXISTS (SELECT 1 FROM invoice_mails x WHERE x.invoice_id = i.id AND x.status = 'SENT')
      ELSE true END`;
const params = (u: User) => [u.id, JSON.stringify([...u.permissions]), today()];

export const notificationsService = {
  async list(user: User, q: { page: number; limit: number; unread: boolean }) {
    const where = `${FROM}${q.unread ? ' AND r.user_id IS NULL' : ''}`;
    const n = (await one<{ total: number; unread: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE r.user_id IS NULL)::int AS unread ${where}`,
      params(user),
    ))!;
    const data = await rows(
      `SELECT n.id, n.kind, n.title, n.body, n.batch_id, n.milestone_id, n.invoice_id, n.created_at, (r.user_id IS NOT NULL) AS is_read
       ${where} ORDER BY n.created_at DESC, n.id LIMIT $4 OFFSET $5`,
      [...params(user), q.limit, (q.page - 1) * q.limit],
    );
    return { data, meta: { ...pageMeta(q.page, q.limit, n.total), unread: n.unread } };
  },

  unread: async (user: User) => (await one<{ unread: number }>(`SELECT count(*)::int AS unread ${FROM} AND r.user_id IS NULL`, params(user)))!,

  /* Marks those given, or all this user sees, as read by this user. */
  async read(user: User, ids: string[] | undefined) {
    const all = await rows<{ id: string }>(
      `INSERT INTO notification_reads (notification_id, user_id)
       SELECT n.id, $1 ${FROM} AND r.user_id IS NULL AND ($4::jsonb IS NULL OR n.id::text IN (SELECT jsonb_array_elements_text($4::jsonb)))
       ON CONFLICT DO NOTHING RETURNING notification_id AS id`,
      [...params(user), ids ? JSON.stringify(ids) : null],
    );
    return { marked: all.length, ...(await notificationsService.unread(user)) };
  },
};
