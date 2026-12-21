-- Each started batch is configured on its own (OPEN_QUESTIONS Q-65): who confirmed its Annexure, fee and engagement order, and
-- when. Empty on the batches there are: one that already runs is past that step, and one that waits is configured when it is
-- confirmed (or, with the setting configure_each_batch off, by its course as before).
ALTER TABLE batches ADD COLUMN configured_at timestamptz;
ALTER TABLE batches ADD COLUMN configured_by uuid REFERENCES users (id);
