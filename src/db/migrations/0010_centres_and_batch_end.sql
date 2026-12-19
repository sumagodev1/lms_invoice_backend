-- The centre of a batch as a record of its own (it was only text on the batch), and the end of a batch taken over from the other
-- system (End batch in IPP, docs/IPP_REQUIREMENT_STARTED_BATCHES.md). Existing batches keep their centre: it is moved into the
-- new list and the batch points to it.

-- ── Centres ──────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE centres (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  code          text CHECK (length(btrim(code)) BETWEEN 1 AND 60),
  district_name text CHECK (length(btrim(district_name)) BETWEEN 1 AND 200),
  source        text NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('API', 'MANUAL')),
  external_id   text CHECK (length(external_id) <= 120),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid REFERENCES users (id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid REFERENCES users (id),
  deleted_at    timestamptz
);
CREATE UNIQUE INDEX uq_centres_code ON centres (lower(code)) WHERE deleted_at IS NULL AND code IS NOT NULL;
CREATE UNIQUE INDEX uq_centres_external ON centres (external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX uq_centres_name ON centres (lower(name), lower(coalesce(district_name, '')), lower(coalesce(code, ''))) WHERE deleted_at IS NULL;

ALTER TABLE batches ADD COLUMN centre_id uuid REFERENCES centres (id);
CREATE INDEX ix_batches_centre ON batches (centre_id);

-- One centre per code; one without a code per name and district. The values of the last synchronization count.
CREATE TEMPORARY TABLE centre_of_batch ON COMMIT DROP AS
  SELECT id AS batch_id, last_synced_at, code, coalesce(name, code) AS name, district,
         coalesce('code ' || lower(code), 'name ' || lower(name) || ' of ' || lower(coalesce(district, ''))) AS key
  FROM (SELECT id, last_synced_at, nullif(btrim(centre_code), '') AS code, nullif(btrim(centre_name), '') AS name, nullif(btrim(district_name), '') AS district FROM batches) b
  WHERE code IS NOT NULL OR name IS NOT NULL;
ALTER TABLE centre_of_batch ADD COLUMN centre_id uuid;
UPDATE centre_of_batch b SET centre_id = k.id FROM (SELECT key, gen_random_uuid() AS id FROM centre_of_batch GROUP BY key) k WHERE k.key = b.key;
INSERT INTO centres (id, name, code, district_name, source)
  SELECT DISTINCT ON (key) centre_id, name, code, district, 'API' FROM centre_of_batch ORDER BY key, last_synced_at DESC NULLS LAST, batch_id;
UPDATE batches SET centre_id = c.centre_id, field_sources = field_sources || '{"centre_id": "API"}'::jsonb FROM centre_of_batch c WHERE c.batch_id = batches.id;
ALTER TABLE batches DROP COLUMN centre_code, DROP COLUMN centre_name, DROP COLUMN district_name;

-- ── A batch that has ended in the other system is told, like one that has started ───────────────────────────────────
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN
  ('BATCH_WAITING', 'BATCH_STARTED', 'BATCH_ENDED', 'BATCH_CHANGED', 'STUDENTS_CHANGED', 'INVOICE_ISSUED', 'INVOICE_FAILED', 'MAIL_FAILED',
   'MILESTONE_UPCOMING', 'MILESTONE_DUE', 'PAYMENT_OVERDUE'));
