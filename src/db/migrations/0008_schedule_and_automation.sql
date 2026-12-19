-- The invoice schedule, automatic invoices with their mail, and notifications. Nothing is switched on by this migration:
-- every Annexure starts with automatic invoices off and no mail address.

-- ── The schedule: a milestone may count its days from the invoice before it ──────────────────────────────────────────
ALTER TABLE milestone_config_items DROP CONSTRAINT milestone_config_items_date_method_check;
ALTER TABLE milestone_config_items ADD CONSTRAINT milestone_config_items_date_method_check CHECK (date_method IN
  ('START_DATE', 'PERCENT_OF_DURATION', 'DAYS_FROM_START', 'END_DATE', 'DAYS_FROM_END', 'FIXED_DATE', 'DAYS_AFTER_PREVIOUS'));
ALTER TABLE milestone_config_items ADD CONSTRAINT milestone_config_items_after_previous_check CHECK
  (date_method <> 'DAYS_AFTER_PREVIOUS' OR (sequence > 1 AND date_value IS NOT NULL AND date_value >= 0));

-- ── What runs by itself, per Annexure (PRD §19 allows automatic issuance once approved; OPEN_QUESTIONS Q-43) ─────────
-- auto_invoice: issue the invoice of a milestone as soon as nothing blocks it. invoice_mail_to: the addresses an automatic
-- invoice is mailed to (never the client's). reminder_days: how long before its date a milestone is announced; empty = never.
ALTER TABLE annexure_types ADD COLUMN auto_invoice boolean NOT NULL DEFAULT false;
ALTER TABLE annexure_types ADD COLUMN invoice_mail_to jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(invoice_mail_to) = 'array');
ALTER TABLE annexure_types ADD COLUMN reminder_days integer DEFAULT 7 CHECK (reminder_days BETWEEN 0 AND 90);

-- Issued by the scheduled job, not by a user (created_by is then empty).
ALTER TABLE invoices ADD COLUMN auto_issued boolean NOT NULL DEFAULT false;

-- ── Mails with an invoice: written with the invoice, sent by a job, tried again when the mail server fails ───────────
CREATE TABLE invoice_mails (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id      uuid NOT NULL REFERENCES invoices (id),
  automatic       boolean NOT NULL DEFAULT false,
  recipients      jsonb NOT NULL CHECK (jsonb_typeof(recipients) = 'array' AND jsonb_array_length(recipients) > 0),
  -- SKIPPED: the invoice was cancelled before the mail left.
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENDING', 'SENT', 'FAILED', 'SKIPPED')),
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_at      timestamptz,
  sent_at         timestamptz,
  last_error      text CHECK (length(last_error) <= 1000),
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid REFERENCES users (id)
);
CREATE INDEX ix_invoice_mails_invoice ON invoice_mails (invoice_id, created_at DESC);
CREATE INDEX ix_invoice_mails_waiting ON invoice_mails (next_attempt_at) WHERE status IN ('PENDING', 'SENDING');

-- ── Notifications ────────────────────────────────────────────────────────────────────────────────────────────────────
-- One row per thing to know, seen by everyone who has the permission in `audience`; `key` keeps a job from saying it twice.
CREATE TABLE notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN
                 ('BATCH_WAITING', 'BATCH_STARTED', 'BATCH_CHANGED', 'STUDENTS_CHANGED', 'INVOICE_ISSUED', 'INVOICE_FAILED', 'MAIL_FAILED',
                  'MILESTONE_UPCOMING', 'MILESTONE_DUE', 'PAYMENT_OVERDUE')),
  key          text NOT NULL UNIQUE,
  title        text NOT NULL,
  body         text NOT NULL,
  audience     text NOT NULL,
  batch_id     uuid REFERENCES batches (id),
  milestone_id uuid REFERENCES batch_milestones (id) ON DELETE CASCADE,
  invoice_id   uuid REFERENCES invoices (id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_notifications_created ON notifications (created_at DESC);

CREATE TABLE notification_reads (
  notification_id uuid NOT NULL REFERENCES notifications (id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users (id),
  read_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, user_id)
);
