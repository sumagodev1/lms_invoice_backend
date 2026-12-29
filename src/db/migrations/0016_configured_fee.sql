-- The fee entered when one started batch is configured (OPEN_QUESTIONS Q-65, project owner, 2026-12-29), when it is not the one of
-- its course: kept until the batch starts, whose terms then take it as a fee of this batch alone. NULL = the fee of the course, as
-- for every row there is.
ALTER TABLE batches ADD COLUMN configured_fee jsonb;
