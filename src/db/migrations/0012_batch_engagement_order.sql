-- The engagement order of one batch (2026-12-21), entered when its course is configured or on the batch. Empty = the one of its
-- client is printed. Optional, so every row there is stays valid.
ALTER TABLE batches ADD COLUMN engagement_order text CHECK (length(engagement_order) <= 200);
