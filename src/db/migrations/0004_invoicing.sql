-- Phase 4: company profile (seller), clients (bill to), invoice quantity history, tax invoices.

-- ── Company profiles: the seller on the tax invoice (PRD §10.2, §10.8, §10.9) ───────────────────────────────────────
-- Changing a profile changes only invoices made afterwards: each invoice keeps a copy of what it printed.
CREATE TABLE company_profiles (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 200),
  address               text NOT NULL CHECK (length(btrim(address)) BETWEEN 2 AND 600),
  state                 text NOT NULL CHECK (length(btrim(state)) BETWEEN 2 AND 60),
  -- GST state code (two digits): with the client's, decides CGST + SGST or IGST (OPEN_QUESTIONS Q-11).
  state_code            text NOT NULL CHECK (state_code ~ '^[0-9]{2}$'),
  country               text NOT NULL DEFAULT 'India' CHECK (length(btrim(country)) BETWEEN 2 AND 60),
  gstin                 text CHECK (gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  pan                   text CHECK (pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),
  email                 text CHECK (length(email) <= 200),
  phone                 text CHECK (length(phone) <= 40),
  bank_name             text CHECK (length(bank_name) <= 120),
  bank_account_name     text CHECK (length(bank_account_name) <= 200),
  bank_account_number   text CHECK (bank_account_number ~ '^[0-9A-Za-z]{6,34}$'),
  bank_ifsc             text CHECK (bank_ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  bank_branch           text CHECK (length(bank_branch) <= 200),
  signatory_name        text CHECK (length(signatory_name) <= 120),
  signatory_designation text CHECK (length(signatory_designation) <= 120),
  logo_document_id      uuid REFERENCES documents (id),
  is_default            boolean NOT NULL DEFAULT false,
  is_active             boolean NOT NULL DEFAULT true,
  created_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid REFERENCES users (id),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by            uuid REFERENCES users (id),
  CHECK (gstin IS NULL OR left(gstin, 2) = state_code),
  CHECK (NOT is_default OR is_active)
);
CREATE UNIQUE INDEX uq_company_profiles_default ON company_profiles (is_default) WHERE is_default;
CREATE UNIQUE INDEX uq_company_profiles_name ON company_profiles (lower(name));

-- ── Clients: the Bill To party (PRD §10.3). The default client is billed unless a batch names another (Q-30). ────────
CREATE TABLE clients (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 200),
  billing_address text NOT NULL CHECK (length(btrim(billing_address)) BETWEEN 2 AND 600),
  state           text NOT NULL CHECK (length(btrim(state)) BETWEEN 2 AND 60),
  state_code      text NOT NULL CHECK (state_code ~ '^[0-9]{2}$'),
  country         text NOT NULL DEFAULT 'India' CHECK (length(btrim(country)) BETWEEN 2 AND 60),
  gstin           text CHECK (gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  buyer_name      text CHECK (length(buyer_name) <= 200),
  -- The code under which the seller is registered with this client, printed as "Vendor Code".
  vendor_code     text CHECK (length(vendor_code) <= 60),
  is_default      boolean NOT NULL DEFAULT false,
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid REFERENCES users (id),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  updated_by      uuid REFERENCES users (id),
  CHECK (gstin IS NULL OR left(gstin, 2) = state_code),
  CHECK (NOT is_default OR is_active)
);
CREATE UNIQUE INDEX uq_clients_default ON clients (is_default) WHERE is_default;
CREATE UNIQUE INDEX uq_clients_name ON clients (lower(name));

-- A batch may name the client billed and the line item of the client's PO (both printed on its invoices).
ALTER TABLE batches ADD COLUMN client_id uuid REFERENCES clients (id);
ALTER TABLE batches ADD COLUMN client_po_line_item text CHECK (length(client_po_line_item) <= 20);

-- ── Invoice quantity history (PRD §9.4): every change of a milestone's invoice quantity, history ─────────────────────
CREATE TABLE milestone_quantity_changes (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id          uuid NOT NULL REFERENCES batches (id),
  milestone_id      uuid NOT NULL REFERENCES batch_milestones (id),
  previous_quantity integer NOT NULL,
  new_quantity      integer NOT NULL CHECK (new_quantity > 0),
  previous_taxable  numeric(14,2) NOT NULL,
  new_taxable       numeric(14,2) NOT NULL,
  previous_total    numeric(14,2) NOT NULL,
  new_total         numeric(14,2) NOT NULL,
  -- The quantity limit at the time (approved candidates, else the batch quantity) and whether the change went above it
  -- (allowed only with the permission invoices.exceed_quantity, PRD §9.5.8).
  quantity_limit    integer NOT NULL,
  exceeds_limit     boolean NOT NULL,
  reason            text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 1000),
  changed_by        uuid NOT NULL REFERENCES users (id),
  changed_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (new_quantity <> previous_quantity)
);
CREATE INDEX ix_quantity_changes_milestone ON milestone_quantity_changes (milestone_id, changed_at DESC);
CREATE INDEX ix_quantity_changes_batch ON milestone_quantity_changes (batch_id, changed_at DESC);
CREATE TRIGGER milestone_quantity_changes_history BEFORE UPDATE OR DELETE ON milestone_quantity_changes
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ── Tax invoices (PRD §7, §10, §17) ─────────────────────────────────────────────────────────────────────────────────
-- One per batch milestone and issue, made by the batch's Annexure service with the milestone's own quantity; stored with every
-- value printed (`content`) and its PDF; never changed: a wrong invoice is cancelled with a reason and a replacement issued.
CREATE TABLE invoices (
  id                 uuid PRIMARY KEY,
  invoice_number     text NOT NULL,
  invoice_date       date NOT NULL,
  due_date           date NOT NULL,
  batch_id           uuid NOT NULL REFERENCES batches (id),
  milestone_id       uuid NOT NULL REFERENCES batch_milestones (id),
  snapshot_id        uuid NOT NULL REFERENCES batch_financial_snapshots (id),
  annexure_type_id   uuid NOT NULL REFERENCES annexure_types (id),
  workflow           text NOT NULL CHECK (workflow IN ('ANNEXURE_1', 'ANNEXURE_2')),
  company_profile_id uuid NOT NULL REFERENCES company_profiles (id),
  client_id          uuid NOT NULL REFERENCES clients (id),
  purchase_order_id  uuid REFERENCES purchase_orders (id),
  po_reference       text,
  milestone_code     text NOT NULL,
  milestone_name     text NOT NULL,
  percentage         numeric(5,2) NOT NULL CHECK (percentage > 0 AND percentage <= 100),
  quantity           integer NOT NULL CHECK (quantity > 0),
  unit_price         numeric(14,2) NOT NULL CHECK (unit_price > 0),
  tax_treatment      text NOT NULL CHECK (tax_treatment IN ('TAXABLE', 'EXEMPT', 'NOT_APPLICABLE')),
  supply_type        text NOT NULL CHECK (supply_type IN ('INTRA_STATE', 'INTER_STATE', 'NO_GST')),
  taxable_amount     numeric(14,2) NOT NULL CHECK (taxable_amount > 0),
  cgst_rate          numeric(5,2) NOT NULL DEFAULT 0,
  cgst_amount        numeric(14,2) NOT NULL DEFAULT 0,
  sgst_rate          numeric(5,2) NOT NULL DEFAULT 0,
  sgst_amount        numeric(14,2) NOT NULL DEFAULT 0,
  igst_rate          numeric(5,2) NOT NULL DEFAULT 0,
  igst_amount        numeric(14,2) NOT NULL DEFAULT 0,
  gst_amount         numeric(14,2) NOT NULL,
  total_amount       numeric(14,2) NOT NULL,
  content            jsonb NOT NULL,
  document_id        uuid NOT NULL REFERENCES documents (id),
  replaces_invoice_id uuid REFERENCES invoices (id),
  status             text NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED', 'CANCELLED')),
  cancelled_at       timestamptz,
  cancelled_by       uuid REFERENCES users (id),
  cancel_reason      text CHECK (length(cancel_reason) <= 1000),
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid REFERENCES users (id),
  CHECK (gst_amount = cgst_amount + sgst_amount + igst_amount),
  CHECK (total_amount = taxable_amount + gst_amount),
  CHECK (due_date >= invoice_date),
  CHECK (status <> 'CANCELLED' OR (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND cancel_reason IS NOT NULL))
);
CREATE UNIQUE INDEX uq_invoices_number ON invoices (invoice_number);
-- No two active invoices for the same batch milestone (PRD §8.5 item 10, §17).
CREATE UNIQUE INDEX uq_invoices_issued ON invoices (milestone_id) WHERE status = 'ISSUED';
CREATE INDEX ix_invoices_batch ON invoices (batch_id, created_at DESC);
CREATE INDEX ix_invoices_date ON invoices (invoice_date DESC);
CREATE INDEX ix_invoices_due ON invoices (due_date) WHERE status = 'ISSUED';
CREATE TRIGGER invoices_history BEFORE UPDATE OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION allow_only_cancellation('ISSUED', 'CANCELLED');

-- ── Settings ────────────────────────────────────────────────────────────────────────────────────────────────────────
INSERT INTO settings (key, value) VALUES
  ('invoice_number_format', '"SARTHI/INV/{FY}/{SEQ:4}"')   -- Q-10
ON CONFLICT (key) DO NOTHING;
