-- A batch of an API is identified by its batch id alone (OPEN_QUESTIONS Q-26, project owner, 2026-12-28). That id is unique already
-- (uq_batches_external); its name is not: two batches there may share one. Only batches entered by hand, which have no such id, are
-- still told apart by their name within a course. Fewer rows are covered than before, so every row there is stays valid.
DROP INDEX uq_batches_name;
CREATE UNIQUE INDEX uq_batches_name ON batches (course_id, lower(name))
  WHERE deleted_at IS NULL AND external_id IS NULL AND course_id IS NOT NULL AND name IS NOT NULL;
