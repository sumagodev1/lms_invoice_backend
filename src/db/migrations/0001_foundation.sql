-- Phase 2 foundation: access control, audit, masters, batches, third-party API, Annexure / milestone / financial
-- configuration, batch financial snapshots, batch milestones, verifications, documents, settings, job runs.

-- Rows of these tables are history: never changed or deleted.
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Rows of % are history and cannot be changed or deleted', TG_TABLE_NAME USING ERRCODE = '23514';
END
$$;

-- ── Access ──────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE roles (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  description text CHECK (length(description) <= 500),
  is_super    boolean NOT NULL DEFAULT false,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid,
  deleted_at  timestamptz
);
CREATE UNIQUE INDEX uq_roles_name ON roles (lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE users (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  email               text NOT NULL CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  password_hash       text NOT NULL,
  role_id             uuid NOT NULL REFERENCES roles (id),
  is_active           boolean NOT NULL DEFAULT true,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  last_login_at       timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid REFERENCES users (id),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  updated_by          uuid REFERENCES users (id),
  deleted_at          timestamptz
);
CREATE UNIQUE INDEX uq_users_email ON users (lower(email)) WHERE deleted_at IS NULL;
CREATE INDEX ix_users_role ON users (role_id);
ALTER TABLE roles ADD CONSTRAINT fk_roles_created_by FOREIGN KEY (created_by) REFERENCES users (id);
ALTER TABLE roles ADD CONSTRAINT fk_roles_updated_by FOREIGN KEY (updated_by) REFERENCES users (id);

CREATE TABLE role_permissions (
  role_id    uuid NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  permission text NOT NULL CHECK (permission ~ '^[a-z_]+\.[a-z_]+$'),
  PRIMARY KEY (role_id, permission)
);

-- A user's own grants (allowed) and denials (not allowed) on top of the role; a denial wins.
CREATE TABLE user_permissions (
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  permission text NOT NULL CHECK (permission ~ '^[a-z_]+\.[a-z_]+$'),
  allowed    boolean NOT NULL,
  PRIMARY KEY (user_id, permission)
);

-- ── Audit (append-only) ─────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE audit_logs (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  action     text NOT NULL,
  entity     text NOT NULL,
  record_id  text,
  before     jsonb,
  after      jsonb,
  reason     text,
  user_id    uuid REFERENCES users (id),
  user_name  text,
  request_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ix_audit_record ON audit_logs (entity, record_id, created_at DESC);
CREATE INDEX ix_audit_created ON audit_logs (created_at DESC);
CREATE INDEX ix_audit_user ON audit_logs (user_id, created_at DESC);
CREATE TRIGGER audit_logs_history BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ── Masters ─────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE programs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 200),
  code        text CHECK (length(btrim(code)) BETWEEN 1 AND 40),
  description text CHECK (length(description) <= 1000),
  source      text NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('API', 'MANUAL')),
  external_id text CHECK (length(external_id) <= 120),
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  uuid REFERENCES users (id),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users (id),
  deleted_at  timestamptz
);
CREATE UNIQUE INDEX uq_programs_name ON programs (lower(name)) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_programs_code ON programs (lower(code)) WHERE deleted_at IS NULL AND code IS NOT NULL;
CREATE UNIQUE INDEX uq_programs_external ON programs (external_id) WHERE external_id IS NOT NULL;

CREATE TABLE courses (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id     uuid NOT NULL REFERENCES programs (id),
  name           text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 300),
  code           text CHECK (length(btrim(code)) BETWEEN 1 AND 40),
  -- Category of trainee / eligibility: the bids quote the same course name for different categories.
  category       text CHECK (length(category) <= 300),
  duration_value integer CHECK (duration_value > 0),
  duration_unit  text CHECK (duration_unit IN ('DAYS', 'WEEKS', 'MONTHS')),
  source         text NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('API', 'MANUAL')),
  external_id    text CHECK (length(external_id) <= 120),
  is_active      boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  created_by     uuid REFERENCES users (id),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  updated_by     uuid REFERENCES users (id),
  deleted_at     timestamptz,
  CHECK ((duration_value IS NULL) = (duration_unit IS NULL))
);
CREATE UNIQUE INDEX uq_courses_name ON courses (program_id, lower(name), lower(coalesce(category, ''))) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_courses_code ON courses (lower(code)) WHERE deleted_at IS NULL AND code IS NOT NULL;
CREATE UNIQUE INDEX uq_courses_external ON courses (external_id) WHERE external_id IS NOT NULL;
CREATE INDEX ix_courses_program ON courses (program_id);

-- ── Annexure types ──────────────────────────────────────────────────────────────────────────────────────────────────
-- `workflow` names the invoice-generation service of the type (domain/invoicing/annexure1.ts or annexure2.ts).
CREATE TABLE annexure_types (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9_]{2,30}$'),
  name        text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  description text CHECK (length(description) <= 1000),
  workflow    text NOT NULL CHECK (workflow IN ('ANNEXURE_1', 'ANNEXURE_2')),
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users (id)
);

-- ── Third-party API ─────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE api_configurations (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                   text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 120),
  base_url               text NOT NULL CHECK (base_url ~ '^https?://'),
  endpoint               text NOT NULL CHECK (length(endpoint) <= 500),
  http_method            text NOT NULL DEFAULT 'GET' CHECK (http_method IN ('GET', 'POST')),
  auth_type              text NOT NULL DEFAULT 'NONE' CHECK (auth_type IN ('NONE', 'API_KEY_HEADER', 'BEARER', 'BASIC')),
  auth_header_name       text CHECK (auth_header_name ~ '^[A-Za-z0-9-]{1,80}$'),
  -- AES-256-GCM of the credentials (lib/secrets.ts); never returned by the API.
  credentials_encrypted  text,
  request_params         jsonb NOT NULL DEFAULT '{}',
  -- Where the list of records is in the response ('' = the response itself), and which response field feeds which
  -- SARTHI field (dot paths). Set from the real API documentation, never assumed.
  records_path           text NOT NULL DEFAULT '',
  field_mapping          jsonb NOT NULL DEFAULT '{}',
  date_format            text NOT NULL DEFAULT 'YYYY-MM-DD' CHECK (date_format IN ('YYYY-MM-DD', 'DD-MM-YYYY', 'DD/MM/YYYY', 'MM/DD/YYYY')),
  sync_frequency_minutes integer CHECK (sync_frequency_minutes >= 5),
  timeout_ms             integer NOT NULL DEFAULT 15000 CHECK (timeout_ms BETWEEN 1000 AND 120000),
  is_enabled             boolean NOT NULL DEFAULT false,
  last_status            text NOT NULL DEFAULT 'NEVER' CHECK (last_status IN ('NEVER', 'OK', 'FAILED')),
  last_checked_at        timestamptz,
  last_error             text,
  last_synced_at         timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  created_by             uuid REFERENCES users (id),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  updated_by             uuid REFERENCES users (id),
  deleted_at             timestamptz,
  CHECK (auth_type <> 'API_KEY_HEADER' OR auth_header_name IS NOT NULL)
);
CREATE UNIQUE INDEX uq_api_configurations_name ON api_configurations (lower(name)) WHERE deleted_at IS NULL;

CREATE TABLE api_sync_logs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  configuration_id uuid NOT NULL REFERENCES api_configurations (id),
  trigger          text NOT NULL CHECK (trigger IN ('SCHEDULED', 'MANUAL')),
  status           text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'SUCCESS', 'PARTIAL', 'FAILED')),
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  records_received integer NOT NULL DEFAULT 0,
  created          integer NOT NULL DEFAULT 0,
  updated          integer NOT NULL DEFAULT 0,
  unchanged        integer NOT NULL DEFAULT 0,
  skipped          integer NOT NULL DEFAULT 0,
  conflicts        integer NOT NULL DEFAULT 0,
  -- [{ record, message }] for records that were skipped
  errors           jsonb NOT NULL DEFAULT '[]',
  error_message    text,
  triggered_by     uuid REFERENCES users (id)
);
CREATE INDEX ix_api_sync_logs_config ON api_sync_logs (configuration_id, started_at DESC);

-- ── Batches ─────────────────────────────────────────────────────────────────────────────────────────────────────────
-- A Draft may be incomplete (a partial API record); an Approved batch has every field. The original batch quantity and the
-- approved candidate quantity are kept apart (BR-04). `field_sources` = { field: 'API' | 'MANUAL' }.
CREATE TABLE batches (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  program_id        uuid REFERENCES programs (id),
  course_id         uuid REFERENCES courses (id),
  name              text CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  batch_quantity    integer CHECK (batch_quantity > 0),
  approved_quantity integer CHECK (approved_quantity >= 0),
  start_date        date,
  end_date          date,
  annexure_type_id  uuid REFERENCES annexure_types (id),
  -- The client's own PO number for the batch, printed on its invoices when set (OPEN_QUESTIONS Q-23).
  client_po_number  text CHECK (length(client_po_number) <= 60),
  status            text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'APPROVED', 'CANCELLED')),
  approved_at       timestamptz,
  approved_by       uuid REFERENCES users (id),
  cancelled_at      timestamptz,
  cancelled_by      uuid REFERENCES users (id),
  cancel_reason     text,
  source            text NOT NULL CHECK (source IN ('API', 'MANUAL')),
  external_id       text CHECK (length(external_id) <= 120),
  field_sources     jsonb NOT NULL DEFAULT '{}',
  last_synced_at    timestamptz,
  remarks           text CHECK (length(remarks) <= 2000),
  created_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid REFERENCES users (id),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid REFERENCES users (id),
  deleted_at        timestamptz,
  CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date),
  CHECK (status <> 'APPROVED' OR (program_id IS NOT NULL AND course_id IS NOT NULL AND name IS NOT NULL
         AND batch_quantity IS NOT NULL AND start_date IS NOT NULL AND end_date IS NOT NULL AND annexure_type_id IS NOT NULL)),
  CHECK (status <> 'CANCELLED' OR (cancelled_at IS NOT NULL AND cancel_reason IS NOT NULL))
);
CREATE UNIQUE INDEX uq_batches_name ON batches (course_id, lower(name))
  WHERE deleted_at IS NULL AND course_id IS NOT NULL AND name IS NOT NULL;
CREATE UNIQUE INDEX uq_batches_external ON batches (external_id) WHERE external_id IS NOT NULL;
CREATE INDEX ix_batches_program ON batches (program_id);
CREATE INDEX ix_batches_course ON batches (course_id);
CREATE INDEX ix_batches_status ON batches (status) WHERE deleted_at IS NULL;

-- An API value that differs from a value SARTHI keeps (entered by hand, or of an approved batch): waits for review.
CREATE TABLE batch_sync_conflicts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id        uuid NOT NULL REFERENCES batches (id),
  field           text NOT NULL,
  local_value     jsonb,
  api_value       jsonb,
  sync_log_id     uuid REFERENCES api_sync_logs (id),
  status          text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACCEPTED', 'DISMISSED')),
  detected_at     timestamptz NOT NULL DEFAULT now(),
  resolved_at     timestamptz,
  resolved_by     uuid REFERENCES users (id),
  resolution_note text
);
CREATE UNIQUE INDEX uq_batch_conflicts_open ON batch_sync_conflicts (batch_id, field) WHERE status = 'OPEN';

-- ── Settings ────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE settings (
  key        text PRIMARY KEY CHECK (key ~ '^[a-z_]{2,60}$'),
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users (id)
);

-- ── Milestone configuration (versioned, per Annexure; optionally per program or course) ─────────────────────────────
CREATE TABLE milestone_config_sets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  annexure_type_id uuid NOT NULL REFERENCES annexure_types (id),
  program_id       uuid REFERENCES programs (id),
  course_id        uuid REFERENCES courses (id),
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 150),
  version          integer NOT NULL CHECK (version > 0),
  effective_from   date NOT NULL,
  effective_to     date,
  status           text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'INACTIVE')),
  activated_at     timestamptz,
  activated_by     uuid REFERENCES users (id),
  notes            text CHECK (length(notes) <= 2000),
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid REFERENCES users (id),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid REFERENCES users (id),
  CHECK (effective_to IS NULL OR effective_to >= effective_from)
);
CREATE UNIQUE INDEX uq_milestone_sets_version ON milestone_config_sets (
  annexure_type_id, coalesce(program_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(course_id, '00000000-0000-0000-0000-000000000000'::uuid), version);

CREATE TABLE milestone_config_items (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  set_id                 uuid NOT NULL REFERENCES milestone_config_sets (id) ON DELETE CASCADE,
  sequence               smallint NOT NULL CHECK (sequence BETWEEN 1 AND 20),
  code                   text NOT NULL CHECK (code ~ '^[A-Z0-9_]{1,10}$'),
  name                   text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 150),
  description            text CHECK (length(description) <= 1000),
  percentage             numeric(5,2) NOT NULL CHECK (percentage > 0 AND percentage <= 100),
  eligibility_type       text NOT NULL CHECK (eligibility_type IN
                           ('COMMENCEMENT', 'MID_COURSE', 'COMPLETION', 'COMPLETION_CERTIFICATION', 'ASSESSMENT', 'PLACEMENT', 'CUSTOM')),
  eligibility_condition  text NOT NULL CHECK (length(btrim(eligibility_condition)) BETWEEN 3 AND 1000),
  date_method            text NOT NULL CHECK (date_method IN
                           ('START_DATE', 'PERCENT_OF_DURATION', 'DAYS_FROM_START', 'END_DATE', 'DAYS_FROM_END', 'FIXED_DATE')),
  date_value             numeric(7,2),
  fixed_date             date,
  -- Verification kinds that must be approved: ["COMMENCEMENT"], ["COMPLETION","CERTIFICATION"], …
  required_verifications jsonb NOT NULL DEFAULT '[]',
  -- Documents the verifications must carry: [{ "code": "PLACEMENT_LIST", "label": "Placement list" }]
  required_documents     jsonb NOT NULL DEFAULT '[]',
  requires_approval      boolean NOT NULL DEFAULT true,
  placement_threshold    numeric(5,2) CHECK (placement_threshold > 0 AND placement_threshold <= 100),
  -- The stipulated period: days after the expected date after which an unmet placement condition makes the milestone
  -- Not Payable (OPEN_QUESTIONS Q-21). Empty = never automatic.
  not_payable_after_days integer CHECK (not_payable_after_days > 0),
  -- Payment due this many days after the invoice date; empty = the payment_terms_days setting.
  payment_terms_days     integer CHECK (payment_terms_days >= 0),
  UNIQUE (set_id, sequence),
  UNIQUE (set_id, code),
  CHECK (date_method NOT IN ('PERCENT_OF_DURATION', 'DAYS_FROM_START', 'DAYS_FROM_END') OR date_value IS NOT NULL),
  CHECK (date_method <> 'PERCENT_OF_DURATION' OR (date_value > 0 AND date_value <= 100)),
  CHECK (date_method <> 'FIXED_DATE' OR fixed_date IS NOT NULL),
  CHECK (eligibility_type <> 'PLACEMENT' OR placement_threshold IS NOT NULL)
);

-- ── Course financial configuration (versioned) ──────────────────────────────────────────────────────────────────────
CREATE TABLE course_financial_configs (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id               uuid NOT NULL REFERENCES courses (id),
  annexure_type_id        uuid NOT NULL REFERENCES annexure_types (id),
  version                 integer NOT NULL CHECK (version > 0),
  -- The approved rate per student. fee_includes_gst: the rate already contains GST (Annexure-II bids).
  fee_per_student         numeric(14,2) NOT NULL CHECK (fee_per_student > 0),
  fee_includes_gst        boolean NOT NULL DEFAULT false,
  pricing_method          text NOT NULL DEFAULT 'PER_CANDIDATE' CHECK (pricing_method IN ('PER_CANDIDATE', 'PER_MONTH', 'PER_DAY')),
  -- Months or days billed per student when priced per month or day (never derived from the duration automatically).
  billing_units           numeric(7,2) CHECK (billing_units > 0),
  tax_treatment           text NOT NULL DEFAULT 'TAXABLE' CHECK (tax_treatment IN ('TAXABLE', 'EXEMPT', 'NOT_APPLICABLE')),
  gst_rate                numeric(5,2) NOT NULL DEFAULT 0 CHECK (gst_rate >= 0 AND gst_rate <= 50),
  -- Optional: a milestone set chosen for this configuration; otherwise the active set of the Annexure (most specific scope).
  milestone_config_set_id uuid REFERENCES milestone_config_sets (id),
  bid_reference           text CHECK (length(bid_reference) <= 200),
  effective_from          date NOT NULL,
  effective_to            date,
  status                  text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'INACTIVE')),
  activated_at            timestamptz,
  activated_by            uuid REFERENCES users (id),
  notes                   text CHECK (length(notes) <= 2000),
  created_at              timestamptz NOT NULL DEFAULT now(),
  created_by              uuid REFERENCES users (id),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              uuid REFERENCES users (id),
  UNIQUE (course_id, annexure_type_id, version),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK (pricing_method = 'PER_CANDIDATE' OR billing_units IS NOT NULL),
  CHECK (tax_treatment = 'TAXABLE' OR (gst_rate = 0 AND NOT fee_includes_gst))
);
CREATE INDEX ix_financial_configs_course ON course_financial_configs (course_id, annexure_type_id, status);

-- ── Batch financial snapshots: the terms a batch is invoiced under (history, never changed) ─────────────────────────
CREATE TABLE batch_financial_snapshots (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id                uuid NOT NULL REFERENCES batches (id),
  revision                integer NOT NULL CHECK (revision > 0),
  annexure_type_id        uuid NOT NULL REFERENCES annexure_types (id),
  financial_config_id     uuid NOT NULL REFERENCES course_financial_configs (id),
  milestone_config_set_id uuid NOT NULL REFERENCES milestone_config_sets (id),
  terms                   jsonb NOT NULL,
  reason                  text,
  created_at              timestamptz NOT NULL DEFAULT now(),
  created_by              uuid REFERENCES users (id),
  UNIQUE (batch_id, revision),
  CHECK (revision = 1 OR reason IS NOT NULL)
);
CREATE TRIGGER batch_financial_snapshots_history BEFORE UPDATE OR DELETE ON batch_financial_snapshots
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- ── Batch milestones ────────────────────────────────────────────────────────────────────────────────────────────────
-- One row per batch and milestone, with the terms of its snapshot, its expected date, its own invoice quantity and its
-- status (kept by events and refreshed by the daily job). `blockers` = what still stops Generate Invoice.
CREATE TABLE batch_milestones (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id                uuid NOT NULL REFERENCES batches (id),
  snapshot_id             uuid NOT NULL REFERENCES batch_financial_snapshots (id),
  sequence                smallint NOT NULL,
  code                    text NOT NULL,
  name                    text NOT NULL,
  description             text,
  percentage              numeric(5,2) NOT NULL CHECK (percentage > 0 AND percentage <= 100),
  eligibility_type        text NOT NULL,
  eligibility_condition   text NOT NULL,
  date_method             text NOT NULL,
  date_value              numeric(7,2),
  fixed_date              date,
  required_verifications  jsonb NOT NULL DEFAULT '[]',
  required_documents      jsonb NOT NULL DEFAULT '[]',
  requires_approval       boolean NOT NULL DEFAULT true,
  placement_threshold     numeric(5,2),
  not_payable_after_days  integer,
  payment_terms_days      integer,
  expected_date           date,
  invoice_quantity        integer NOT NULL CHECK (invoice_quantity > 0),
  -- DEFAULT = follows the setting invoice_quantity_default; MANUAL = changed by a user (history in Phase 4).
  invoice_quantity_source text NOT NULL DEFAULT 'DEFAULT' CHECK (invoice_quantity_source IN ('DEFAULT', 'MANUAL')),
  status                  text NOT NULL DEFAULT 'NOT_DUE' CHECK (status IN
                            ('NOT_DUE', 'UPCOMING', 'DUE', 'GENERATED', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'NOT_ELIGIBLE', 'CANCELLED')),
  can_generate            boolean NOT NULL DEFAULT false,
  blockers                jsonb NOT NULL DEFAULT '[]',
  not_eligible            boolean NOT NULL DEFAULT false,
  not_eligible_reason     text,
  not_eligible_at         timestamptz,
  not_eligible_by         uuid REFERENCES users (id),
  status_refreshed_at     timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  updated_by              uuid REFERENCES users (id),
  UNIQUE (batch_id, sequence),
  CHECK (NOT not_eligible OR not_eligible_reason IS NOT NULL)
);
CREATE INDEX ix_batch_milestones_status ON batch_milestones (status, expected_date);

-- ── Verifications (per batch and kind) ──────────────────────────────────────────────────────────────────────────────
CREATE TABLE milestone_verifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id        uuid NOT NULL REFERENCES batches (id),
  kind            text NOT NULL CHECK (kind IN
                    ('COMMENCEMENT', 'MID_COURSE', 'COMPLETION', 'CERTIFICATION', 'ASSESSMENT', 'PLACEMENT', 'ATTENDANCE')),
  status          text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED', 'APPROVED', 'REJECTED', 'WITHDRAWN')),
  -- The day it happened: commenced on, completed on, assessed on, placement verified on.
  event_date      date NOT NULL,
  details         jsonb NOT NULL DEFAULT '{}',
  remarks         text CHECK (length(remarks) <= 2000),
  submitted_by    uuid NOT NULL REFERENCES users (id),
  submitted_at    timestamptz NOT NULL DEFAULT now(),
  decided_by      uuid REFERENCES users (id),
  decided_at      timestamptz,
  decision_reason text CHECK (length(decision_reason) <= 2000),
  CHECK (status NOT IN ('APPROVED', 'REJECTED') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (status <> 'REJECTED' OR decision_reason IS NOT NULL)
);
-- One live (submitted or approved) verification per batch and kind.
CREATE UNIQUE INDEX uq_verifications_live ON milestone_verifications (batch_id, kind) WHERE status IN ('SUBMITTED', 'APPROVED');

-- Placement figures of a PLACEMENT verification. Placed = employed + self-employed − counted in both (no double count).
CREATE TABLE placement_verifications (
  verification_id       uuid PRIMARY KEY REFERENCES milestone_verifications (id),
  successful_candidates integer NOT NULL CHECK (successful_candidates > 0),
  employed              integer NOT NULL CHECK (employed >= 0),
  self_employed         integer NOT NULL CHECK (self_employed >= 0),
  in_both               integer NOT NULL DEFAULT 0 CHECK (in_both >= 0),
  placement_percentage  numeric(5,2) NOT NULL CHECK (placement_percentage >= 0 AND placement_percentage <= 100),
  CHECK (in_both <= employed AND in_both <= self_employed),
  CHECK (employed + self_employed - in_both <= successful_candidates)
);

-- ── Documents (evidence, later PDFs) ────────────────────────────────────────────────────────────────────────────────
CREATE TABLE documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type  text NOT NULL CHECK (owner_type IN ('VERIFICATION', 'PAYMENT', 'INVOICE', 'PURCHASE_ORDER', 'TEMPLATE')),
  owner_id    uuid NOT NULL,
  kind        text NOT NULL CHECK (kind ~ '^[A-Z0-9_]{2,40}$'),
  file_name   text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  mime_type   text NOT NULL,
  size_bytes  integer NOT NULL CHECK (size_bytes > 0),
  sha256      text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key text NOT NULL UNIQUE,
  uploaded_by uuid REFERENCES users (id),
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  deleted_by  uuid REFERENCES users (id)
);
CREATE INDEX ix_documents_owner ON documents (owner_type, owner_id) WHERE deleted_at IS NULL;

-- ── Job runs ────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE job_runs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job         text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status      text NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'SUCCESS', 'FAILED')),
  summary     jsonb,
  error       text
);
CREATE INDEX ix_job_runs_job ON job_runs (job, started_at DESC);

-- One run of a job at a time across processes: a run takes the row until `locked_until` (freed when it ends).
CREATE TABLE job_locks (
  job          text PRIMARY KEY,
  locked_until timestamptz,
  locked_by    text
);
