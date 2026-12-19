-- Batches that start in another system (IPP, docs/IPP_REQUIREMENT_STARTED_BATCHES.md) and arrive here by themselves, and any
-- number of Annexures. Existing rows keep working as they are: the new switch is off and the new columns are empty.

-- ── Any number of Annexures: STANDARD works by its configured rules alone (domain/invoicing/standard.ts) ─────────────
ALTER TABLE annexure_types DROP CONSTRAINT annexure_types_workflow_check;
ALTER TABLE annexure_types ADD CONSTRAINT annexure_types_workflow_check CHECK (workflow IN ('ANNEXURE_1', 'ANNEXURE_2', 'STANDARD'));
ALTER TABLE invoices DROP CONSTRAINT invoices_workflow_check;
ALTER TABLE invoices ADD CONSTRAINT invoices_workflow_check CHECK (workflow IN ('ANNEXURE_1', 'ANNEXURE_2', 'STANDARD'));
ALTER TABLE annexure_types ADD COLUMN created_by uuid REFERENCES users (id);
CREATE UNIQUE INDEX uq_annexure_types_name ON annexure_types (lower(name));

-- ── The connection: asked as often as every minute; auto_start = programs and courses that are new are added, and a batch that
-- has started there is approved here as soon as its course is configured (OPEN_QUESTIONS Q-45) ───────────────────────
ALTER TABLE api_configurations DROP CONSTRAINT api_configurations_sync_frequency_minutes_check;
ALTER TABLE api_configurations ADD CONSTRAINT api_configurations_sync_frequency_minutes_check CHECK (sync_frequency_minutes >= 1);
ALTER TABLE api_configurations ADD COLUMN auto_start boolean NOT NULL DEFAULT false;

-- ── What the other system says of the batch. Shown, never part of the financial terms ───────────────────────────────
ALTER TABLE batches ADD COLUMN api_configuration_id uuid REFERENCES api_configurations (id);
ALTER TABLE batches ADD COLUMN external_code text CHECK (length(external_code) <= 60);
-- { id, code, name }: the course as named there, also while it is not known which course it is here.
ALTER TABLE batches ADD COLUMN external_course jsonb;
ALTER TABLE batches ADD COLUMN centre_code text CHECK (length(centre_code) <= 60);
ALTER TABLE batches ADD COLUMN centre_name text CHECK (length(centre_name) <= 200);
ALTER TABLE batches ADD COLUMN district_name text CHECK (length(district_name) <= 200);
ALTER TABLE batches ADD COLUMN external_started_at timestamptz;
ALTER TABLE batches ADD COLUMN external_ended_at timestamptz;

-- The courses of the other system that are a course of here: several may be one (the same technology at two centres).
-- courses.external_id stays the id of the course that was added from there.
CREATE TABLE course_links (
  external_id   text PRIMARY KEY CHECK (length(external_id) <= 120),
  external_name text,
  course_id     uuid NOT NULL REFERENCES courses (id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES users (id)
);
CREATE INDEX ix_course_links_course ON course_links (course_id);

-- The number of students is kept in the other system: when it changes there, the milestones without an invoice follow, and the log
-- of their student counts says so. Empty changed_by = the system.
ALTER TABLE milestone_quantity_changes ALTER COLUMN changed_by DROP NOT NULL;
