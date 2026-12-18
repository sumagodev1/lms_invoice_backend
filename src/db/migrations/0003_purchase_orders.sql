-- Phase 3: PO templates (versions, one active per scope, activation history), document numbering, purchase orders.

-- A financial document can only be cancelled: status from TG_ARGV[0] to TG_ARGV[1], with the cancellation columns. Any other
-- change, and any delete, is refused (financial records are history).
CREATE FUNCTION allow_only_cancellation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  kept CONSTANT text[] := ARRAY['status', 'cancelled_at', 'cancelled_by', 'cancel_reason'];
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = TG_ARGV[0] AND NEW.status = TG_ARGV[1]
     AND (to_jsonb(NEW) - kept) = (to_jsonb(OLD) - kept) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Rows of % are history: they can only be cancelled', TG_TABLE_NAME USING ERRCODE = '23514';
END
$$;

-- Documents are never deleted; only their removal mark can be set, and never on a generated PDF (PO or invoice).
CREATE FUNCTION guard_documents() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  removable CONSTANT text[] := ARRAY['deleted_at', 'deleted_by'];
BEGIN
  IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - removable) = (to_jsonb(OLD) - removable)
     AND OLD.deleted_at IS NULL AND OLD.kind NOT IN ('PO_PDF', 'INVOICE_PDF') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Documents are history and cannot be changed or deleted' USING ERRCODE = '23514';
END
$$;
CREATE TRIGGER documents_history BEFORE UPDATE OR DELETE ON documents FOR EACH ROW EXECUTE FUNCTION guard_documents();

-- ── Document numbers (PRD §16) ──────────────────────────────────────────────────────────────────────────────────────
-- One counter per series and per number with its counter left out ("SARTHI/PO/2026-27/{SEQ}"): a new financial year, or a
-- new format, starts its own counter, and the same format always continues the same one. Taken with an UPDATE … RETURNING
-- in the transaction of the document, so two users never get the same number and a failed generation leaves no gap.
CREATE TABLE number_sequences (
  series     text NOT NULL CHECK (series ~ '^[A-Z_]{2,20}$'),
  scope      text NOT NULL CHECK (length(scope) BETWEEN 1 AND 120),
  last_value integer NOT NULL CHECK (last_value > 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (series, scope)
);

-- ── PO templates (PRD §11) ──────────────────────────────────────────────────────────────────────────────────────────
-- A template applies to a scope: an Annexure and / or a program, or everything when both are empty. Its content is in
-- versions; one version at most is active per scope (across templates). The scope of a template never changes.
CREATE TABLE po_templates (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code             text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{2,30}$'),
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  description      text CHECK (length(description) <= 1000),
  annexure_type_id uuid REFERENCES annexure_types (id),
  program_id       uuid REFERENCES programs (id),
  scope_key        text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid REFERENCES users (id),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid REFERENCES users (id),
  deleted_at       timestamptz,
  CHECK (scope_key = coalesce(annexure_type_id::text, '*') || ':' || coalesce(program_id::text, '*'))
);
CREATE UNIQUE INDEX uq_po_templates_code ON po_templates (lower(code)) WHERE deleted_at IS NULL;

-- A Draft version can be edited; once activated a version never changes (a change is a new version), so every PO printed
-- with it can be traced to exactly what it said.
CREATE TABLE po_template_versions (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id             uuid NOT NULL REFERENCES po_templates (id),
  version                 integer NOT NULL CHECK (version > 0),
  scope_key               text NOT NULL,
  status                  text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'INACTIVE')),
  title                   text NOT NULL DEFAULT 'PURCHASE ORDER' CHECK (length(btrim(title)) BETWEEN 2 AND 60),
  company_name            text NOT NULL CHECK (length(btrim(company_name)) BETWEEN 2 AND 200),
  company_address         text NOT NULL CHECK (length(btrim(company_address)) BETWEEN 2 AND 600),
  company_gstin           text CHECK (company_gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  company_contact         text CHECK (length(company_contact) <= 300),
  logo_document_id        uuid REFERENCES documents (id),
  -- e.g. SARTHI/PO/{FY}/{SEQ:4} (OPEN_QUESTIONS Q-10); checked by the API (domain/numbering.ts).
  number_format           text NOT NULL CHECK (length(number_format) BETWEEN 3 AND 60),
  -- Optional "To" block (who the PO is addressed to).
  recipient_name          text CHECK (length(recipient_name) <= 200),
  recipient_address       text CHECK (length(recipient_address) <= 600),
  recipient_gstin         text CHECK (recipient_gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  intro_text              text CHECK (length(intro_text) <= 2000),
  -- The batch details printed, in order: ["PROGRAM","COURSE","BATCH", …] (modules/po/po-templates.service.ts).
  batch_fields            jsonb NOT NULL,
  show_financial_details  boolean NOT NULL DEFAULT true,
  show_gst                boolean NOT NULL DEFAULT true,
  show_milestone_schedule boolean NOT NULL DEFAULT true,
  terms_and_conditions    text CHECK (length(terms_and_conditions) <= 6000),
  signatory_name          text CHECK (length(signatory_name) <= 120),
  signatory_designation   text CHECK (length(signatory_designation) <= 120),
  footer_text             text CHECK (length(footer_text) <= 500),
  notes                   text CHECK (length(notes) <= 2000),
  activated_at            timestamptz,
  activated_by            uuid REFERENCES users (id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  created_by              uuid REFERENCES users (id),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              uuid REFERENCES users (id),
  UNIQUE (template_id, version),
  CHECK (status = 'DRAFT' OR activated_at IS NOT NULL)
);
CREATE UNIQUE INDEX uq_po_template_active ON po_template_versions (scope_key) WHERE status = 'ACTIVE';

-- Every activation and deactivation (PRD §11.4), history.
CREATE TABLE po_template_activations (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  template_version_id uuid NOT NULL REFERENCES po_template_versions (id),
  action              text NOT NULL CHECK (action IN ('ACTIVATED', 'DEACTIVATED')),
  scope_key           text NOT NULL,
  -- ACTIVATED: the version it replaced; DEACTIVATED by a replacement: the version that replaced it.
  related_version_id  uuid REFERENCES po_template_versions (id),
  reason              text CHECK (length(reason) <= 1000),
  acted_by            uuid REFERENCES users (id),
  acted_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_po_template_activations ON po_template_activations (template_version_id, acted_at DESC);
CREATE TRIGGER po_template_activations_history BEFORE UPDATE OR DELETE ON po_template_activations
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ── Purchase orders ─────────────────────────────────────────────────────────────────────────────────────────────────
-- Issued once with its number, the template version and every value printed (`content`), and its PDF; never changed: a
-- wrong PO is cancelled with a reason and a new one generated. A number is never reused, even after a cancellation.
CREATE TABLE purchase_orders (
  id                  uuid PRIMARY KEY,
  po_number           text NOT NULL,
  po_date             date NOT NULL,
  batch_id            uuid NOT NULL REFERENCES batches (id),
  snapshot_id         uuid NOT NULL REFERENCES batch_financial_snapshots (id),
  template_id         uuid NOT NULL REFERENCES po_templates (id),
  template_version_id uuid NOT NULL REFERENCES po_template_versions (id),
  template_version    integer NOT NULL,
  quantity            integer NOT NULL CHECK (quantity > 0),
  taxable_amount      numeric(14,2) NOT NULL CHECK (taxable_amount >= 0),
  gst_amount          numeric(14,2) NOT NULL CHECK (gst_amount >= 0),
  total_amount        numeric(14,2) NOT NULL,
  content             jsonb NOT NULL,
  document_id         uuid NOT NULL REFERENCES documents (id),
  status              text NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED', 'CANCELLED')),
  cancelled_at        timestamptz,
  cancelled_by        uuid REFERENCES users (id),
  cancel_reason       text CHECK (length(cancel_reason) <= 1000),
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid REFERENCES users (id),
  CHECK (total_amount = taxable_amount + gst_amount),
  CHECK (status <> 'CANCELLED' OR (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND cancel_reason IS NOT NULL))
);
CREATE UNIQUE INDEX uq_purchase_orders_number ON purchase_orders (po_number);
-- One issued PO per batch (OPEN_QUESTIONS Q-28): a new one only after the issued one is cancelled.
CREATE UNIQUE INDEX uq_purchase_orders_issued ON purchase_orders (batch_id) WHERE status = 'ISSUED';
CREATE INDEX ix_purchase_orders_batch ON purchase_orders (batch_id, created_at DESC);
CREATE INDEX ix_purchase_orders_date ON purchase_orders (po_date DESC);
CREATE TRIGGER purchase_orders_history BEFORE UPDATE OR DELETE ON purchase_orders
  FOR EACH ROW EXECUTE FUNCTION allow_only_cancellation('ISSUED', 'CANCELLED');

-- ── Settings ────────────────────────────────────────────────────────────────────────────────────────────────────────
INSERT INTO settings (key, value) VALUES
  ('po_quantity_basis', '"ORIGINAL"'),          -- Q-29: or "APPROVED_ELSE_ORIGINAL"
  ('verification_self_approval', 'true')        -- Q-25 (stored, so it shows on the settings screen)
ON CONFLICT (key) DO NOTHING;
