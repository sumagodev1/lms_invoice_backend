-- The table of an Annexure as its Word file has it, and payment terms for each of its rows (OPEN_QUESTIONS Q-80, project owner,
-- 2027-01-01). Nothing is filled in here: the table comes from the file the user uploads, the terms from who configures them.

-- The headings and column widths of the table: { "file_name", "uploaded_at", "columns": [{ "label", "width" }] }. NULL = no table yet.
ALTER TABLE annexure_types ADD COLUMN row_table jsonb;

CREATE TABLE annexure_rows (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  annexure_type_id uuid NOT NULL REFERENCES annexure_types (id),
  position         integer NOT NULL CHECK (position > 0),
  -- COURSE: a numbered row, which has payment terms. HEADING: a line between them, such as the name of a group.
  kind             text NOT NULL CHECK (kind IN ('COURSE', 'HEADING')),
  sr_no            text,
  programme        text,
  duration         text,
  -- The text of every cell, as in the file.
  cells            jsonb NOT NULL,
  -- Not in the file uploaded last. Kept: batches may follow it, and it comes back with its terms when a later file has it again.
  removed_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid REFERENCES users (id),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid REFERENCES users (id),
  CHECK (kind = 'HEADING' OR (sr_no IS NOT NULL AND programme IS NOT NULL))
);
CREATE INDEX ix_annexure_rows_type ON annexure_rows (annexure_type_id, position);

-- Payment terms of one row: a milestone configuration of its own. NULL = as before, of the Annexure, a program or a course.
ALTER TABLE milestone_config_sets ADD COLUMN annexure_row_id uuid REFERENCES annexure_rows (id);
DROP INDEX uq_milestone_sets_version;
CREATE UNIQUE INDEX uq_milestone_sets_version ON milestone_config_sets (
  annexure_type_id, coalesce(program_id, '00000000-0000-0000-0000-000000000000'::uuid),
  coalesce(course_id, '00000000-0000-0000-0000-000000000000'::uuid), coalesce(annexure_row_id, '00000000-0000-0000-0000-000000000000'::uuid), version);
-- One set of terms in use for each row: new ones take the place of those before.
CREATE UNIQUE INDEX uq_milestone_sets_row_active ON milestone_config_sets (annexure_row_id) WHERE annexure_row_id IS NOT NULL AND status = 'ACTIVE';

-- The row of its Annexure a batch follows, chosen when it is configured. NULL = the terms of the whole Annexure, as for every batch there is.
ALTER TABLE batches ADD COLUMN annexure_row_id uuid REFERENCES annexure_rows (id) ON DELETE SET NULL;
