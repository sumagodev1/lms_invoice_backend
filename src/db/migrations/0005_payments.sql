-- Phase 5: payments received against invoices (PRD §12).
--
-- Every payment is its own transaction with the outstanding before and after it (§12.6). A wrong entry is never changed or
-- deleted: it is reversed with a reason (a REVERSAL row that names it), and an edit is a reversal plus a new payment that names
-- the one it replaces. Received on an invoice = payments − reversals.

CREATE TABLE invoice_payments (
  id                     uuid PRIMARY KEY,
  transaction_number     text NOT NULL CHECK (char_length(transaction_number) BETWEEN 1 AND 60),
  invoice_id             uuid NOT NULL REFERENCES invoices (id),
  entry_type             text NOT NULL CHECK (entry_type IN ('PAYMENT', 'REVERSAL')),
  reverses_payment_id    uuid REFERENCES invoice_payments (id),
  replaces_payment_id    uuid REFERENCES invoice_payments (id),
  amount                 numeric(14,2) NOT NULL CHECK (amount > 0),
  payment_date           date NOT NULL,
  transaction_reference  text CHECK (char_length(transaction_reference) <= 100),
  payment_mode           text CHECK (payment_mode ~ '^[A-Z0-9_]{2,30}$'),
  remarks                text CHECK (char_length(remarks) <= 1000),
  reason                 text CHECK (char_length(reason) <= 1000),
  previous_outstanding   numeric(14,2) NOT NULL,
  new_outstanding        numeric(14,2) NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  created_by             uuid NOT NULL REFERENCES users (id),
  -- A reversal names the payment it reverses and says why; a payment names none.
  CONSTRAINT ck_invoice_payments_reversal CHECK ((entry_type = 'REVERSAL') = (reverses_payment_id IS NOT NULL)),
  CONSTRAINT ck_invoice_payments_reason CHECK ((entry_type = 'PAYMENT' AND replaces_payment_id IS NULL) OR reason IS NOT NULL),
  CONSTRAINT ck_invoice_payments_replaces CHECK (entry_type = 'PAYMENT' OR replaces_payment_id IS NULL),
  CONSTRAINT ck_invoice_payments_mode CHECK (entry_type = 'REVERSAL' OR payment_mode IS NOT NULL),
  CONSTRAINT ck_invoice_payments_outstanding CHECK (
    new_outstanding = CASE WHEN entry_type = 'PAYMENT' THEN previous_outstanding - amount ELSE previous_outstanding + amount END)
);

CREATE UNIQUE INDEX uq_invoice_payments_number ON invoice_payments (transaction_number);
-- A payment is reversed at most once and replaced at most once.
CREATE UNIQUE INDEX uq_invoice_payments_reversal ON invoice_payments (reverses_payment_id) WHERE reverses_payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_invoice_payments_replacement ON invoice_payments (replaces_payment_id) WHERE replaces_payment_id IS NOT NULL;
CREATE INDEX ix_invoice_payments_invoice ON invoice_payments (invoice_id, created_at);
CREATE INDEX ix_invoice_payments_date ON invoice_payments (payment_date);

CREATE TRIGGER invoice_payments_history BEFORE UPDATE OR DELETE ON invoice_payments
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

INSERT INTO settings (key, value) VALUES
  ('payment_number_format', '"SARTHI/PAY/{FY}/{SEQ:5}"'),
  ('payment_modes', '["NEFT", "RTGS", "IMPS", "UPI", "CHEQUE", "DEMAND_DRAFT", "OTHER"]'),
  ('payment_allow_overpayment', 'false')
ON CONFLICT (key) DO NOTHING;
